'use strict';
// What changed in an instance's mods since the last time the game ran without crashing (the Crash Assistant's
// "This started after you updated Sodium 0.6.1 → 0.6.3"). A launch takes a snapshot of the mods it runs with; a session
// that ends without crashing (and wasn't stopped from Junction, or part of a culprit hunt) keeps it as the last good launch.
// snapshotMods and diffMods are pure; the file is <instance>/last-good-launch.json.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { readJson, writeJson } = require('../util');
const { changeSentence } = require('./crashanalyzer');

const GOOD_FILE = 'last-good-launch.json';

/** The parts of a mod list item a snapshot keeps. items: listContent('mod') entries, with sha1 from content.json. */
function snapshotMods(items) {
  return (items || []).map((m) => ({
    file: m.file,
    fileName: m.fileName || path.basename(String(m.file || '')),
    modId: m.modId || null,
    title: m.title || m.fileName || m.file,
    version: m.versionName || m.version || '',
    sha1: m.sha1 || null,
    enabled: m.enabled !== false,
    source: m.source || 'local',
    projectId: m.projectId != null ? String(m.projectId) : null,
    versionId: m.versionId != null ? String(m.versionId) : null,
    layer: m.layer || 'mine',
  }));
}

/** Whether two snapshot entries are the same mod: by mod id, then by project, then by file name. */
function sameMod(a, b) {
  if (a.modId && b.modId) return a.modId.toLowerCase() === b.modId.toLowerCase();
  if (a.projectId && b.projectId) return a.source === b.source && a.projectId === b.projectId;
  return String(a.fileName).toLowerCase() === String(b.fileName).toLowerCase();
}

const versionOf = (m) => m.version || m.fileName || '';

/**
 * The changes from `prev` (the last good launch's snapshot) to `now`, in the order they are most worth trying:
 * updated, added, turned on, removed, turned off. Each: { kind, title, modId, file, from, to, prev, now }.
 * prev = null (no good launch yet) gives null: nothing is known to have changed.
 */
function diffMods(prev, now) {
  if (!Array.isArray(prev)) return null;
  const cur = Array.isArray(now) ? now : [];
  const out = [];
  const used = new Set();
  for (const n of cur.filter((m) => m.enabled)) {
    const matches = prev.filter((p) => sameMod(p, n));
    const p = matches.find((x) => x.enabled) || matches[0];
    if (p) used.add(p);
    if (p && p.enabled) {
      const differs = p.sha1 && n.sha1 ? p.sha1 !== n.sha1 : versionOf(p) !== versionOf(n);
      if (differs) out.push({ kind: 'updated', prev: p, now: n });
    } else {
      out.push({ kind: p ? 'enabled' : 'added', prev: p || null, now: n });
    }
  }
  for (const p of prev.filter((m) => m.enabled)) {
    if (cur.some((n) => n.enabled && sameMod(p, n))) continue;
    const off = cur.find((n) => !n.enabled && sameMod(p, n));
    out.push({ kind: off ? 'disabled' : 'removed', prev: p, now: off || null });
  }
  const ORDER = ['updated', 'added', 'enabled', 'removed', 'disabled'];
  return out
    .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
    .map((c) => {
      const m = c.now || c.prev;
      return {
        kind: c.kind,
        title: m.title,
        modId: m.modId ? m.modId.toLowerCase() : null,
        file: m.file,
        from: c.prev ? versionOf(c.prev) : null,
        to: c.now ? versionOf(c.now) : null,
        prev: c.prev,
        now: c.now,
      };
    });
}

const goodPath = (instDir) => path.join(instDir, GOOD_FILE);
/** { at, mods } or null. */
async function loadGoodLaunch(instDir) {
  const r = await readJson(goodPath(instDir), null).catch(() => null);
  return r && Array.isArray(r.mods) ? r : null;
}
async function saveGoodLaunch(instDir, mods, at = Date.now()) { await writeJson(goodPath(instDir), { at, mods }); }
async function clearGoodLaunch(instDir) { await fsp.rm(goodPath(instDir), { force: true }); }

module.exports = { snapshotMods, diffMods, sameMod, changeSentence, loadGoodLaunch, saveGoodLaunch, clearGoodLaunch, GOOD_FILE };
