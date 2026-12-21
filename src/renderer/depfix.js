'use strict';
// Mods that can't start together, or look like they will crash: the check before Play (and after combining packs or templates), the review of the fix,
// and its Undo. The checking and fixing is core/content/depfix.js.

/** The line the combine reviews (template, second pack, updates) say about what happens afterwards. */
const MODFIX_AFTER_NOTE = 'When the files are in, Junction checks that the mods fit together. If something doesn’t, you see the fix before anything is changed.';

/** What mods advise against but the loader still starts. */
function modAdvice(texts) {
  if (!texts?.length) return null;
  return h('details', { class: 'rv-group' }, h('summary', null, 'These start, but a mod advises against the pairing', h('span', { class: 'count' }, String(texts.length))), modLines(texts, 40));
}

/** texts: lines, or a missing mod from problemGroups() (one line, the mods that need it folded under it). */
function modLines(texts, open = 12) {
  const line = (t) => (typeof t === 'string' ? h('li', null, t) : missingLine(t));
  const rows = h('ul', { class: 'modfix-lines' }, texts.slice(0, open).map(line));
  if (texts.length <= open) return rows;
  return h('div', null, rows, h('details', null, h('summary', null, `${texts.length - open} more`), h('ul', { class: 'modfix-lines' }, texts.slice(open).map(line))));
}

/**
 * Loader problems for a list: one entry per missing mod ({ id, name, off, by: [names] }) instead of one line per mod that
 * needs it (thirteen "… needs Fabric API" lines become "Fabric API is missing. 13 mods need it."); other problems stay text.
 */
function problemGroups(problems) {
  const out = [];
  const groups = new Map();
  for (const p of problems || []) {
    if (!p.missing) { out.push(p.text); continue; }
    let g = groups.get(p.missing.id);
    if (!g) { g = { id: p.missing.id, name: p.missing.name, off: p.missing.off, by: [], texts: [] }; groups.set(p.missing.id, g); out.push(g); }
    if (p.by && !g.by.includes(p.by)) g.by.push(p.by);
    g.texts.push(p.text);
  }
  // A missing mod only one mod needs keeps the loader's own sentence (it says which version).
  return out.map((x) => (typeof x !== 'string' && x.by.length <= 1 ? x.texts[0] : x));
}

function missingLine(g) {
  const n = g.by.length;
  return h('li', { class: 'modfix-missing' },
    `${g.name} is ${g.off ? 'turned off' : 'missing'}. ${n} mods need it.`,
    h('details', null, h('summary', null, 'Which mods'), h('div', { class: 'muted small' }, g.by.join(', '))));
}

/** The warnings "Start anyway" hasn't been pressed for yet. */
const newRisks = (r) => (r.risks || []).filter((x) => !x.accepted);

const rememberedHow = (x) => `${x.how === 'leave' ? 'You chose “Leave it for now”' : 'You pressed “Start anyway”'}${x.at ? ` · ${ago(x.at)}` : ''}`;

/** The warnings Junction doesn't ask about before Play, each with a way to be asked again. onForgot(keys): after a reset. */
function rememberedChoices(inst, items, { open = false, onForgot } = {}) {
  if (!items?.length) return null;
  let kept = [...items];
  const count = h('span', { class: 'count' });
  const list = h('div', { class: 'modfix-list' });
  const all = h('button', { class: 'btn sm', type: 'button', onclick: () => forget(kept) }, icon('undo'), 'Reset all');
  const forget = async (some) => {
    const keys = some.map((x) => x.key);
    try { await call('deps:forget', inst.id, keys); } catch (e) { toast(e.message, 'error'); return; }
    kept = kept.filter((x) => !keys.includes(x.key));
    draw();
    onForgot?.(keys);
  };
  const draw = () => {
    count.textContent = String(kept.length);
    all.hidden = kept.length < 2;
    list.replaceChildren(...kept.map((x) => h('div', { class: 'modfix-row modfix-kept' },
      h('div', null, h('div', { class: 'i-title' }, x.text), h('div', { class: 'muted small' }, rememberedHow(x))),
      h('button', { class: 'btn sm', type: 'button', onclick: () => forget([x]) }, 'Reset'))));
    if (!kept.length) list.append(h('div', { class: 'muted small' }, 'Nothing is remembered now. Junction asks again before the next Play.'));
  };
  draw();
  return h('details', { class: 'rv-group', open }, h('summary', null, 'Remembered choices', count),
    h('div', { class: 'modfix-memory' }, h('div', { class: 'muted small' }, 'Junction doesn’t ask about these before Play until one of the mods in them is added, removed or updated.'), list, all));
}

/** Before Play: if the loader would refuse these mods, or they look like they will crash, say why. Resolves true to go on launching. */
async function modsCheckBeforePlay(inst) {
  const slow = setTimeout(() => toast(`Checking that ${inst.name}’s mods fit together…`, 'info', 6000), 700);
  const r = await call('deps:check', inst.id).catch(() => null); // a check that fails never stands between you and Play
  clearTimeout(slow);
  if (!r) return true;
  const risks = newRisks(r);
  if (!r.problems.length && !risks.length) return true;
  const sure = r.problems.length > 0;
  return new Promise((resolve) => {
    let answered = false;
    const done = (v) => { answered = true; resolve(v); };
    modal({
      title: sure ? 'These mods won’t start together' : 'These mods may crash the game',
      body: [
        h('p', { style: { margin: 0, lineHeight: 1.5 } }, sure ? `Minecraft would stop with an error. This is what’s wrong in ${inst.name}:` : `Junction found this in ${inst.name}:`),
        modLines(sure ? problemGroups(r.problems) : risks.map((p) => p.text)),
        sure && risks.length ? h('div', null, h('b', null, 'Also likely to cause trouble'), modLines(risks.map((p) => p.text), 6)) : null,
        h('div', { class: 'hint' }, `“Fix…” looks for versions that fit and shows you every change before making it.${risks.length ? ' After “Start anyway”, Junction doesn’t ask about these warnings again until those mods change.' : ''}`),
      ],
      actions: [
        { label: 'Cancel', class: 'ghost', onClick: () => done(false) },
        { label: 'Start anyway', onClick: async () => { if (risks.length) await call('deps:accept', inst.id, risks.map((x) => x.key)).catch(() => {}); done(true); } },
        { label: 'Fix…', class: 'primary', icon: 'check', onClick: () => { done(false); modFixDialog(inst); } },
      ],
      onClose: () => { if (!answered) resolve(false); },
    });
  });
}

/** After combining packs or templates: when something doesn't fit, the fix review opens right away. */
async function afterModChange(instId) {
  try {
    const r = await call('deps:check', instId);
    if (!r.problems.length && !newRisks(r).length) return;
    await modFixDialog(await call('inst:get', instId), { afterChange: true });
  } catch (e) { toast(`Couldn't check whether the mods fit together: ${e.message}`, 'warn', 8000); }
}

/** ⋯ → "Check that the mods fit together". */
async function modCheckDialog(inst) {
  let r;
  try { r = await call('deps:check', inst.id); } catch (e) { toast(e.message, 'error'); return; }
  if (r.problems.length || newRisks(r).length) { modFixDialog(inst); return; }
  // Nothing new: only warnings the user has already decided about, or nothing at all. No lookups needed to show that.
  const kept = r.remembered.length;
  modal({
    title: kept ? 'Nothing new to ask about' : 'The mods fit together',
    body: [
      h('p', { style: { margin: 0, lineHeight: 1.5 } }, kept
        ? `Every mod in ${inst.name} has what it needs. Junction still sees ${kept === 1 ? 'a warning' : `${kept} warnings`} you decided about before.`
        : `Every mod in ${inst.name} has what it needs, and Junction found nothing it uses that is missing.`),
      rememberedChoices(inst, r.remembered, { open: true }),
      modAdvice(r.advice),
    ],
    actions: [
      r.undo ? { label: 'Undo the last fix', class: 'ghost', icon: 'undo', onClick: () => undoModFix(inst, r.undo) } : null,
      kept ? { label: 'Look for a fix…', onClick: () => { modFixDialog(inst); } } : null,
      { label: 'OK', class: 'primary' },
    ].filter(Boolean),
  });
}

async function undoModFix(inst, stamp) {
  await call('pack:undo', inst.id, stamp);
  toast(`Undid the fix: ${inst.name} has the files it had before`, 'good');
  if (state.view === 'instance' && state.params?.id === inst.id) go('instance', state.params);
}

/** The review: what changes, what you have to pick, and what is left. Nothing is changed until "Fix". */
async function modFixDialog(inst, { afterChange = false } = {}) {
  toast(`Working out a fix for ${inst.name}. Follow it in Activity.`, 'info', 4000);
  let p;
  try { p = await call('deps:plan', inst.id); } catch (e) { toast(e.message, 'error'); return; }
  if (!p.problems.length && !p.risks.length && !p.choices.length) { toast(`${inst.name}’s mods fit together`, 'good'); return; }
  // choice id -> { off: rel }, { use: id }, { leave: true } or, for a group, { separate: true }; none: not decided (after a reset)
  const picked = new Map();
  // A version that fits, when there is one; when there is none, turning the mod off (it can't work as it is). Mods that clash
  // with each other have no such default: which one goes is yours to pick.
  const suggestion = (c) => {
    if (c.kind === 'group') return c.uses.length && c.best === 'swap' ? { use: c.uses[0].id } : { separate: true };
    if (c.uses.length) return { use: c.uses[0].id };
    if ((c.kind === 'unsolved' || c.kind === 'code') && c.options.length) return { off: c.options[0].rel };
    return { leave: true };
  };
  for (const c of p.choices) picked.set(c.id, c.left ? (c.kind === 'group' ? { separate: true } : { leave: true }) : suggestion(c));
  const groupOf = (c) => (c.group ? p.choices.find((g) => g.id === c.group) : null);
  // A member of a group whose other-pack copy is picked doesn't count: that copy fixes it.
  const active = (c) => !groupOf(c) || Boolean(picked.get(c.group)?.separate);
  const values = () => p.choices.filter(active).map((c) => picked.get(c.id)).filter(Boolean);
  const changing = () => p.changes.length + p.manual.length > 0 || values().some((x) => x.off || x.use);
  const leaving = () => p.choices.filter((c) => c.kind === 'code' && active(c) && picked.get(c.id)?.leave).map((c) => c.id); // only warnings are remembered
  let btn = null;
  const sync = () => {
    if (!btn) return;
    const only = !changing() && leaving().length > 0;
    btn.lastChild.textContent = only ? 'Leave as is' : 'Fix';
    btn.disabled = !only && !changing();
  };
  const row = (title, sub, why) => h('div', { class: 'modfix-row' },
    h('div', { class: 'i-title' }, title),
    h('div', { class: 'muted small' }, sub),
    why.map((w) => h('div', { class: 'faint small' }, w)));
  const versionText = (c) => `${c.add ? `Adds ${c.to}` : `${c.from} → ${c.to}`} · from ${packShort(c.via)}${c.beta ? ` · ${c.beta}` : ''}${c.pack ? ` · replaces ${packShort(c.pack)}’s copy` : ''}`;
  const changes = p.changes.map((c) => row(c.title, versionText(c), c.why));
  const manual = p.manual.map((c) => row(c.title, `${c.to} · only you can download this one from ${packShort(c.via)}; Junction shows you where and watches your Downloads folder`, c.why));
  const radio = (c, label, sub, value, extra = null) => h('label', { class: 'ps-choice' },
    h('input', { type: 'radio', name: `modfix-${c.id}`, checked: JSON.stringify(picked.get(c.id)) === JSON.stringify(value), onchange: () => { picked.set(c.id, value); drawPicks(); sync(); } }),
    h('div', null, h('div', { class: 'i-title' }, label), sub ? h('div', { class: 'muted small' }, sub) : null, extra));
  // A choice's own picks: another version, turning a mod off, or leaving it. `pick` makes the radios set something else
  // (a group with one problem shows its member's picks itself).
  const picksOf = (c, pick = radio) => {
    let leave = 'The game won’t start while this is unsolved, so Junction keeps telling you before Play.';
    if (c.kind === 'code') leave = c.left ? 'You chose this before. Junction doesn’t ask about it before Play.' : 'The game may crash or get stuck while loading. Junction won’t ask about it before Play again unless these mods change.';
    return [
      ...c.uses.map((u) => pick(c, `Change ${u.title}`, versionText(u), { use: u.id })),
      ...c.options.map((o) => pick(c, `Turn off ${o.title}`,
        `${packShort(o.from)}${o.also.length ? ` · also turns off ${o.also.map((a) => a.title).join(', ')}, which need${o.also.length === 1 ? 's' : ''} it` : ''}`, { off: o.rel })),
      pick(c, 'Leave it for now', leave, { leave: true }),
    ];
  };
  const choice = (c) => h('div', { class: 'modfix-choice' },
    c.texts.map((t) => h('div', { class: 'i-title' }, t)),
    c.kind === 'unsolved' || (c.kind === 'code' && !c.uses.length) ? h('div', { class: 'muted small' }, 'Junction found no version that fits. Turning the mod off lets the rest work.') : null,
    picksOf(c));
  // Problems with one cause: the other pack's copy of that mod once at the top, then each problem on its own.
  const groupBox = (g, members) => {
    const n = members.length;
    const swapped = Boolean(picked.get(g.id)?.use);
    // One problem: nothing to do "one by one". Its own picks sit next to the other pack's copy, as radios of the same group.
    const one = n === 1 ? members[0] : null;
    const memberPick = (c, label, sub, value) => h('label', { class: 'ps-choice' },
      h('input', { type: 'radio', name: `modfix-${g.id}`, checked: !swapped && JSON.stringify(picked.get(c.id)) === JSON.stringify(value), onchange: () => { picked.set(g.id, { separate: true }); picked.set(c.id, value); drawPicks(); sync(); } }),
      h('div', null, h('div', { class: 'i-title' }, label), sub ? h('div', { class: 'muted small' }, sub) : null));
    return h('div', { class: 'modfix-choice modfix-group' },
      h('div', { class: 'i-title' }, one ? one.texts.join(' ') : `${n} mods use something ${g.cause}${g.causeVersion ? ` ${g.causeVersion}` : ''} doesn’t have`),
      g.uses.map((u) => {
        // One pack's copy, or that pack's copies of it and of the mods it would otherwise break.
        const fixes = u.fixes ?? g.fixes;
        const breaks = u.breaks || g.breaks;
        const parts = [u, ...(u.also || [])];
        const label = parts.length > 1 ? `Use ${packShort(u.via)}’s ${andList(parts.map((x) => x.title))}` : `Use ${packShort(u.via)}’s copy of ${u.title}`;
        const steps = parts.length > 1 ? parts.map((x) => `${x.title} ${x.from} → ${x.to}`).join(', ') : `${u.from} → ${u.to}`;
        return radio(g, label, `${steps} · from ${packShort(u.via)} · fixes ${fixes} ${fixes === 1 ? 'problem' : 'problems'}`, { use: u.id },
          breaks.length ? h('div', { class: 'warn small modfix-breaks' }, icon('alert', 13), `It would also break: ${breaks.slice(0, 3).join(' ')}${breaks.length > 3 ? ` And ${breaks.length - 3} more.` : ''}`)
            : h('div', { class: 'faint small' }, 'Nothing else breaks with it.'));
      }),
      one ? picksOf(one, memberPick) : null,
      !one && g.uses.length ? radio(g, 'Fix them one by one', g.separate ? `Versions that fit fix ${g.separate} of the ${g.keys.length} problems; you pick for each one.` : 'Junction found no version that fits for these; you pick what happens to each one.', { separate: true }) : null,
      swapped || one ? null : h('div', { class: 'modfix-members' }, members.map(choice)));
  };
  const picks = h('div');
  // Choices you decided about before stay under "Remembered choices" until you reset them there.
  const shownChoices = () => p.choices.filter((c) => !c.left && !c.group);
  const drawPicks = () => {
    const list = shownChoices().map((c) => (c.kind === 'group' ? groupBox(c, p.choices.filter((m) => m.group === c.id && !m.left)) : choice(c)));
    picks.hidden = !list.length;
    picks.replaceChildren(list.length ? h('div', null, h('b', null, list.length === 1 ? 'Your pick' : 'Your picks'), h('div', { class: 'modfix-list' }, list)) : null);
  };
  drawPicks();
  const memory = rememberedChoices(inst, p.remembered, { onForgot: (keys) => {
    for (const c of p.choices) {
      if (!c.left || !c.keys?.some((k) => keys.includes(k))) continue;
      c.left = false;
      picked.set(c.id, suggestion(c));
    }
    drawPicks();
    sync();
  } });
  const group = (title, rows) => (rows.length ? h('div', null, h('b', null, title), h('div', { class: 'modfix-list' }, rows)) : null);
  const wrong = [...p.problems, ...p.risks];
  const m = modal({
    title: `Fix ${inst.name}’s mods`,
    wide: true,
    body: [
      h('p', { style: { margin: 0, lineHeight: 1.5, color: 'var(--muted)' } },
        `${afterChange ? 'The files are in, but some mods don’t fit together. ' : ''}Nothing changes until you press Fix. Every file that is replaced or turned off is backed up first, so you can undo this. Worlds and config files are not touched.`),
      wrong.length ? h('details', { class: 'rv-group' }, h('summary', null, 'What’s wrong now', h('span', { class: 'count' }, String(wrong.length))), modLines(wrong, 40)) : null,
      group(`Versions that change (${changes.length})`, changes),
      group(`You download these (${manual.length})`, manual),
      picks,
      memory,
      modAdvice(p.advice),
      p.warnings.length ? h('div', { class: 'notice warn' }, icon('alert'), p.warnings.slice(0, 4).join(' ')) : null,
    ],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: 'Fix', class: 'primary', icon: 'check', onClick: async () => {
        if (!changing()) {
          const { left } = await call('deps:leave', inst.id, p.token, leaving());
          toast(`Junction won’t ask about ${left.length === 1 ? 'that warning' : `those ${left.length} warnings`} before Play until the mods change. “Check that the mods fit together” in the ⋯ menu shows ${left.length === 1 ? 'it' : 'them'}.${p.problems.length ? ' The game still won’t start until the rest is solved.' : ''}`, 'good', 9000);
          return;
        }
        const v = values();
        const r = await call('deps:apply', inst.id, p.token, v.map((x) => x.off).filter(Boolean), v.map((x) => x.use).filter(Boolean), leaving());
        modFixDone(inst, r);
      } },
    ],
    backdropClose: false,
  });
  btn = m.el.querySelectorAll('.m-foot .btn')[1];
  sync();
}

function modFixDone(inst, r) {
  if (state.view === 'instance' && state.params?.id === inst.id) go('instance', state.params);
  const done = [
    ...r.replaced.map((c) => `${c.title}: ${c.from} → ${c.to}`),
    ...r.added.map((c) => `Added ${c.title} ${c.to}`),
    ...r.turnedOff.map((t) => `Turned off ${t}`),
  ];
  const waiting = Boolean(r.blockedSession);
  const fresh = r.fresh || [];
  const still = r.remaining.filter((t) => !fresh.includes(t));
  modal({
    title: r.remaining.length ? 'Changed, but not everything is solved' : 'Fixed',
    body: [
      done.length ? modLines(done, 20) : null,
      waiting ? h('div', { class: 'notice' }, icon('info'), 'Some files still need your download. Press Continue to see them.') : null,
      fresh.length ? h('div', { class: 'notice warn' }, icon('alert'), h('div', null, h('b', null, 'New since the fix: Junction checked again and found this'), modLines(fresh))) : null,
      still.length ? h('div', null, h('b', null, waiting ? 'Still open until those arrive' : 'Still wrong'), modLines(still)) : null,
      fresh.length ? h('div', { class: 'hint' }, '“Check that the mods fit together” in the ⋯ menu looks for a fix for these too.') : null,
      r.left.length ? h('div', null, h('b', null, 'Left as it is: not asked about before Play until these mods change'), modLines(r.left, 6)) : null,
      h('div', { class: 'hint' }, `If something breaks, “Check that the mods fit together” in ${inst.name}’s ⋯ menu offers Undo, as does Undo here.`),
    ],
    actions: [
      { label: 'Undo', class: 'ghost', icon: 'undo', onClick: () => undoModFix(inst, r.backup) },
      { label: waiting ? 'Continue' : 'OK', class: 'primary', onClick: () => { if (waiting) blockedDialog(r.blockedSession, inst.id); } },
    ],
    backdropClose: false,
  });
}
