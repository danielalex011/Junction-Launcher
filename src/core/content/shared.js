'use strict';
// Mods both linked packs ship (the same project on the same site, one file of it in each pack): the newer of the two copies is
// used (v0.2.10), whichever pack it comes from. "Newer" means the higher version number when the two file names differ only in
// their numbers, and otherwise uploaded later: on CurseForge a later upload has a higher file ID, on Modrinth the version's
// publish date says so (`info`, see PackLink.versionInfo). The same file in both packs, neither telling, or a match by file
// name only: the main pack's. Config files and other overrides are always the main pack's.
// A copy you changed or added yourself (not byte for byte either pack's) is left alone here.
// Everything in this file is pure: the callers read the disk and write the changes.
const path = require('path');
const { layerOf } = require('../instances');
const { contentType } = require('./modpacks');

const sha = (s) => String(s || '').toLowerCase();
const projectKey = (f) => (f && f.source && f.source !== 'local' && f.source !== 'pack' && f.projectId != null ? `${f.source}:${f.projectId}` : null);

/**
 * The project a content.json entry is a copy of. A pack file that is untouched is the pack's project, even if the entry was
 * identified on the other site; one you swapped by hand may only say so through what the pack ships there.
 */
function entryKey(e) {
  const shipped = layerOf(e) !== 'mine' ? projectKey(e.packFile) : null;
  if (shipped && e.sha1 && sha(e.packFile.sha1) === sha(e.sha1)) return shipped;
  return projectKey(e) || shipped;
}

/** Map project key -> { key, main, second } for the projects each pack ships exactly one file of. */
function sharedPairs(mainFiles, secondFiles) {
  const one = (files) => {
    const map = new Map();
    for (const f of files || []) {
      const k = projectKey(f);
      if (!k || !contentType(f.rel)) continue;
      map.set(k, map.has(k) ? null : f); // two files of one project: no telling which replaces which
    }
    return map;
  };
  const a = one(mainFiles);
  const b = one(secondFiles);
  const out = new Map();
  for (const [key, main] of a) {
    const second = b.get(key);
    if (main && second && contentType(main.rel) === contentType(second.rel)) out.set(key, { key, main, second });
  }
  return out;
}

const sameFile = (p) => (p.main.sha1 && p.second.sha1 ? sha(p.main.sha1) === sha(p.second.sha1) : String(p.main.versionId) === String(p.second.versionId));

/** When a pack's file was uploaded, as a number that only compares with the same site's. NaN when unknown. */
function uploaded(f, info) {
  if (f.versionId == null) return NaN;
  if (f.source === 'curseforge') return Number(f.versionId);
  return Date.parse(info?.get(String(f.versionId))?.date || '');
}

/**
 * Which of two files has the higher version number, going by file names that differ only in their numbers:
 * 1 (b's), -1 (a's), or 0 when the names can't tell.
 */
function byNumbers(a, b) {
  const read = (f) => {
    const name = path.basename(String(f.rel || '')).toLowerCase();
    return { shape: name.replace(/\d+/g, '#'), numbers: (name.match(/\d+/g) || []).map(Number) };
  };
  const x = read(a);
  const y = read(b);
  if (x.shape !== y.shape) return 0;
  const at = x.numbers.findIndex((n, i) => n !== y.numbers[i]);
  return at < 0 ? 0 : Math.sign(y.numbers[at] - x.numbers[at]);
}

/**
 * Whose copy of a shared mod is used: 'pack2' only when the second pack's file is the newer one, or when the mod check's pick
 * (`info.prefer`, see PackLink.copyPrefs) says so. A pick is kept whichever copy is newer, so an update never switches it back.
 */
function winnerOf(pair, info) {
  const pick = info?.prefer?.get(pair.key);
  if (pick === 'pack' || pick === 'pack2') return pick;
  if (sameFile(pair)) return 'pack';
  const numbers = byNumbers(pair.main, pair.second);
  if (numbers) return numbers > 0 ? 'pack2' : 'pack';
  return uploaded(pair.second, info) > uploaded(pair.main, info) ? 'pack2' : 'pack';
}

/** The project keys where the second pack's copy is used. */
function secondWins(pairs, info) {
  return new Set([...pairs.values()].filter((p) => winnerOf(p, info) === 'pack2').map((p) => p.key));
}

const versionOf = (f, info) => f.versionName || info?.get(String(f.versionId))?.name || fileVersion(f.rel);

/**
 * The version part of a mod's file name: from the first part that starts with a number to the last part that differs from
 * `other`'s name. 'kubejs-neoforge-2101.7.2-build.377.jar' (vs build.374) -> '2101.7.2-build.377',
 * 'lithostitched-1.8.1-neoforge-21.1.jar' (vs 1.8.0) -> '1.8.1'. Without `other`: the first part that starts with a number.
 * The file name when nothing like that is in it.
 */
function fileVersion(rel, other = null) {
  const parts = (r) => path.basename(String(r || '')).replace(/\.(jar|zip)$/i, '').split(/[-_+]/);
  const numeric = (x) => /^v?\d/i.test(x || '');
  const a = parts(rel);
  const b = other ? parts(other) : [];
  const first = a.findIndex(numeric);
  if (first < 0) return path.basename(String(rel));
  let last = first;
  if (other) for (let i = a.length - 1; i >= 0; i--) if (a[i] !== b[i]) { last = i; break; }
  return a.slice(Math.min(first, last), Math.max(first, last) + 1).join('-');
}

/** The content.json entries that are a copy of this shared mod: [[rel, entry]]. */
function copiesOf(entries, pair) {
  const shas = new Set([pair.main.sha1, pair.second.sha1].filter(Boolean).map(sha));
  return Object.entries(entries).filter(([rel, e]) => contentType(rel) && (entryKey(e) === pair.key || (e.sha1 && shas.has(sha(e.sha1)))));
}

/** A copy that is byte for byte one of the two packs' files: that pack's, even when it is labelled as yours. */
const isPackFile = (pair, e) => Boolean(e.sha1) && [pair.main.sha1, pair.second.sha1].filter(Boolean).map(sha).includes(sha(e.sha1));

/** A copy in a pack's layer that is neither pack's file: you changed it yourself. */
const changedByYou = (pair, e) => Boolean(e.sha1) && ![pair.main.sha1, pair.second.sha1].filter(Boolean).map(sha).includes(sha(e.sha1));

/**
 * Files that are the second pack's newer copy of a shared mod but aren't in its layer: the only copy of that mod here, byte for
 * byte the second pack's (counted as yours, or as a changed main-pack file). [[rel, the second pack's file]].
 */
function adoptable(entries, mainFiles, secondFiles, info) {
  const out = [];
  for (const p of sharedPairs(mainFiles, secondFiles).values()) {
    if (winnerOf(p, info) !== 'pack2' || !p.second.sha1) continue;
    const copies = copiesOf(entries, p);
    if (copies.length === 1 && sha(copies[0][1].sha1) === sha(p.second.sha1) && layerOf(copies[0][1]) !== 'pack2') out.push([copies[0][0], p.second]);
  }
  return out;
}

/** Main-pack files that are left out because the second pack's newer copy is already here: Set of rel. */
function shadowedRels(entries, mainFiles, secondFiles, info) {
  const out = new Set();
  for (const p of sharedPairs(mainFiles, secondFiles).values()) {
    if (winnerOf(p, info) !== 'pack2' || !p.second.sha1) continue;
    if (p.main.sha1 && Object.values(entries).some((e) => sha(e.sha1) === sha(p.main.sha1))) continue; // the main pack's is here too
    if (Object.values(entries).some((e) => layerOf(e) === 'pack2' && sha(e.sha1) === sha(p.second.sha1))) out.add(p.main.rel);
  }
  return out;
}

/**
 * What it takes for every shared mod to be there once, in the newer copy, given the files as they are (or will be).
 *   lost      project keys that may have no copy left because a file is being removed: the main pack's is brought back
 *   coming    project keys whose winning file is being downloaded already: not brought a second time (`waiting` says what it replaces)
 * Returns { rows, bring: [{ key, layer, file, replaces: [rel] }], drop: [rel], relabel: [{ rel, layer, file }], waiting: Map,
 * superseded: [main-pack rel the second pack's newer copy stands in for] }.
 * A row, for the reviews: { key, title, type, use: 'pack'|'pack2', usedVersion, otherVersion, state }, state being
 *   'stays' (the winning copy is here already) · 'switch' (the copy in use changes) · 'changed' (the copy here is neither
 *   pack's file: you changed it or put another version in; it stays, `hereVersion` says which) · 'absent' (neither is here).
 * `chosen`: the copy in use was picked in the mod check (see winnerOf).
 */
function sharedPlan(entries, mainFiles, secondFiles, info, { lost = new Set(), coming = new Set() } = {}) {
  const pairs = sharedPairs(mainFiles, secondFiles);
  const out = { rows: [], bring: [], drop: [], relabel: [], waiting: new Map(), superseded: [] };
  for (const p of pairs.values()) {
    const use = winnerOf(p, info);
    const file = use === 'pack2' ? p.second : p.main;
    const copies = copiesOf(entries, p);
    // A mod both packs ship is never "your own copy": a copy labelled yours that is one of the packs' files is that pack's file,
    // and one that is neither pack's is another version you put in its place (it stays, like a pack file you changed).
    const inPacks = copies.filter(([, e]) => layerOf(e) !== 'mine' || isPackFile(p, e));
    const otherVersion = copies.find(([, e]) => layerOf(e) === 'mine' && !isPackFile(p, e));
    const row = {
      key: p.key, title: null, type: contentType(file.rel), use, usedVersion: versionOf(file, info),
      otherVersion: versionOf(use === 'pack2' ? p.main : p.second, info), sha1: file.sha1 || null, blocked: Boolean(file.blocked), state: 'stays',
    };
    row.title = copies.map(([, e]) => e.title || e.meta?.name).find(Boolean) || p.main.title || p.second.title || path.basename(file.rel).replace(/\.(jar|zip)$/i, '');
    const same = sameFile(p);
    // Some sites give two builds the same version number: the file names say which is which.
    const loser = use === 'pack2' ? p.main : p.second;
    if (!same && row.usedVersion === row.otherVersion) [row.usedVersion, row.otherVersion] = [fileVersion(file.rel, loser.rel), fileVersion(loser.rel, file.rel)];
    if (info?.prefer?.has(p.key)) row.chosen = true;
    if (!same) out.rows.push(row);
    const changed = otherVersion || inPacks.find(([, e]) => changedByYou(p, e));
    if (changed) {
      row.state = 'changed';
      row.hereVersion = changed[1].versionName || changed[1].meta?.version || fileVersion(changed[0]);
      continue;
    }
    if (use === 'pack2') out.superseded.push(p.main.rel);
    const have = inPacks.find(([, e]) => file.sha1 && sha(e.sha1) === sha(file.sha1));
    const others = inPacks.filter((c) => c !== have).map(([rel]) => rel);
    if (have) {
      if (!same && layerOf(have[1]) !== use) out.relabel.push({ rel: have[0], layer: use, file });
      if (others.length) { out.drop.push(...others); row.state = 'switch'; }
    } else if (same) {
      continue;
    } else if (coming.has(p.key)) {
      out.waiting.set(p.key, others);
      row.state = others.length ? 'switch' : 'stays';
    } else if (others.length || use === 'pack2' || lost.has(p.key)) { // the main pack ships it, so one copy should be here
      out.bring.push({ key: p.key, layer: use, file, replaces: others });
      row.state = 'switch';
    } else row.state = 'absent';
  }
  // The second pack drops a mod whose copy was in use, and the main pack ships it: the main pack's comes back.
  for (const f of mainFiles || []) {
    const k = projectKey(f);
    if (!k || pairs.has(k) || !lost.has(k) || coming.has(k) || !contentType(f.rel)) continue;
    if (Object.entries(entries).some(([rel, e]) => contentType(rel) && (entryKey(e) === k || (f.sha1 && sha(e.sha1) === sha(f.sha1))))) continue;
    if (out.bring.some((b) => b.key === k)) continue;
    out.bring.push({ key: k, layer: 'pack', file: f, replaces: [] });
  }
  out.rows.sort((a, b) => a.title.localeCompare(b.title));
  return out;
}

/** A pack file as it will look in content.json, for working out a plan before anything is written. */
const virtualEntry = (f, layer) => ({
  fromPack: layer === 'pack', fromPack2: layer === 'pack2' || undefined, source: f.source, projectId: f.projectId, versionId: f.versionId, sha1: f.sha1, title: f.title,
});

module.exports = { fileVersion, sameFile, isPackFile, adoptable, projectKey, entryKey, sharedPairs, winnerOf, secondWins, shadowedRels, sharedPlan, virtualEntry, copiesOf };
