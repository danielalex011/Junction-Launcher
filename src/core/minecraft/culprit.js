'use strict';
// "Find the culprit": a guided half-split test for a crash nothing in the logs explains. Half of the mods still in
// question are turned off, the player presses Play and answers "Did it crash?", and the half that holds the culprit is
// kept, until one mod is left. A last check turns off only that mod: if the game still crashes, it isn't one mod.
// Then every other mod is turned back on (the culprit stays off).
// Libraries (mods another switched-on mod needs) stay on all the time, or the test would crash for the wrong reason.
// Modpack mods may be turned off for the test (the start dialog says so); they are never removed or changed.
//
// startHunt / answerHunt are pure; the state lives in <instance>/culprit-hunt.json. switchHunt / stopHunt do the switching:
// what is about to be turned off is always on disk first, so Stop can undo it even if Junction closes halfway.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { readJson, writeJson } = require('../util');
const modreqs = require('../content/modreqs');

const HUNT_FILE = 'culprit-hunt.json';
const isLocked = (m) => m?.layer === 'pack' || m?.layer === 'pack2';
const firstHalf = (xs) => xs.slice(0, Math.ceil(xs.length / 2));

/**
 * The mods (by file) that another switched-on mod needs, from what the jars declare. files: [{ rel, jar }] where jar is
 * modreqs.readJar output (null for a jar that can't be read). env: { loader, mcVersion, loaderVersion }.
 */
function librariesOf(files, env) {
  const { provided, active } = modreqs.collect(files.filter((f) => f.jar), env);
  const libs = new Set();
  for (const p of active) {
    for (const d of p.deps || []) {
      if (d.type !== 'required') continue;
      const target = provided.get(d.modId);
      if (target && target.rel && target.rel !== p.rel) libs.add(target.rel);
    }
  }
  return libs;
}

/** About how many launches a hunt over n mods takes: the halvings plus the last check. */
const roundsFor = (n) => (n <= 0 ? 0 : Math.ceil(Math.log2(Math.max(1, n))) + 1);

/**
 * A new hunt. mods: the switched-on mods ([{ file, title, layer }]); libraries: a Set of files that stay on.
 * Throws when there is nothing to test.
 */
function startHunt({ mods, libraries = new Set(), now = Date.now() }) {
  const on = (mods || []).filter((m) => m && m.file && m.enabled !== false);
  const candidates = on.filter((m) => !libraries.has(m.file)).map((m) => m.file).sort();
  if (!candidates.length) throw new Error('There are no mods to test: every switched-on mod is needed by another one.');
  const info = {};
  for (const m of on) if (candidates.includes(m.file)) info[m.file] = { title: m.title || path.basename(m.file), layer: m.layer || 'mine' };
  const state = {
    v: 1,
    startedAt: now,
    mods: info,
    total: candidates.length,
    libraries: on.length - candidates.length,
    packMods: candidates.filter((f) => isLocked(info[f])).length,
    rounds: roundsFor(candidates.length),
    candidates,
    phase: 'split',
    step: 1,
    offNow: [],
    touched: [],
    answers: [],
    lastExit: null,
    result: null,
  };
  return plan(state);
}

/** Picks what is off in the current step. */
function plan(state) {
  const s = { ...state, lastExit: null };
  if (s.candidates.length === 1 && s.phase === 'split') s.phase = 'confirm';
  s.offNow = s.phase === 'confirm' ? [...s.candidates] : firstHalf(s.candidates);
  s.touched = [...new Set([...s.touched, ...s.offNow])];
  return s;
}

/** The answer to "Did it crash?" for the current step. Returns the next state (phase 'done' with a result at the end). */
function answerHunt(state, crashed) {
  if (!state || state.phase === 'done') return state;
  const s = { ...state, answers: [...state.answers, { step: state.step, off: state.offNow.length, crashed: Boolean(crashed) }] };
  if (s.phase === 'confirm') {
    const file = s.candidates[0];
    s.phase = 'done';
    s.offNow = crashed ? [] : [file];
    s.lastExit = null;
    s.result = crashed
      ? { culprit: null, file, title: s.mods[file]?.title || file }
      : { culprit: file, file, title: s.mods[file]?.title || file, layer: s.mods[file]?.layer || 'mine' };
    return s;
  }
  const off = new Set(s.offNow);
  // Crashed with these off: the culprit is among the ones still on. No crash: it's among the ones that were off.
  s.candidates = crashed ? s.candidates.filter((f) => !off.has(f)) : s.candidates.filter((f) => off.has(f));
  s.step += 1;
  return plan(s);
}

/** Which files to switch on and off to get from `before` to `after` (only files the hunt itself touched). */
function togglesBetween(before, after) {
  const wasOff = new Set(before?.offNow || []);
  const isOff = new Set(after?.offNow || []);
  return {
    turnOff: [...isOff].filter((f) => !wasOff.has(f)),
    turnOn: [...wasOff].filter((f) => !isOff.has(f)),
  };
}

/** What Stop turns back on: everything the hunt turned off, except a culprit it found. */
function restoreList(state) {
  if (!state) return [];
  const keep = state.result?.culprit || null;
  return (state.touched || []).filter((f) => f !== keep);
}

const huntPath = (instDir) => path.join(instDir, HUNT_FILE);
async function loadHunt(instDir) {
  const s = await readJson(huntPath(instDir), null).catch(() => null);
  return s && s.v === 1 ? s : null;
}
async function saveHunt(instDir, state) { await writeJson(huntPath(instDir), state); }
async function clearHunt(instDir) { await fsp.rm(huntPath(instDir), { force: true }); }

/**
 * Moves the mods from `before` (null: a new hunt) to `after` and saves it. setMany(files, enabled) does the switching.
 * The record on disk is written first, with every file either step turns off and `switching: true`. If a switch fails, the
 * mods go back to `before`; if that fails too (or Junction closes in between), that record stays and Stop works from it.
 */
async function switchHunt(instDir, before, after, setMany) {
  const apply = async (from, to) => {
    const { turnOn, turnOff } = togglesBetween(from, to);
    if (turnOn.length) await setMany(turnOn, true);
    if (turnOff.length) await setMany(turnOff, false);
  };
  const touched = [...new Set([...(before?.touched || []), ...after.touched])];
  await saveHunt(instDir, { ...(before || after), touched, switching: true });
  try {
    await apply(before, after);
    await saveHunt(instDir, after);
  } catch (e) {
    try {
      await apply(after, before);
      if (before) await saveHunt(instDir, before); else await clearHunt(instDir);
    } catch { /* the record stays: the card offers Stop */ }
    throw e;
  }
  return after;
}

/** Turns back on what the hunt turned off (except a culprit it found), then forgets the hunt. A failure keeps the record. */
async function stopHunt(instDir, setMany) {
  const back = restoreList(await loadHunt(instDir));
  if (back.length) await setMany(back, true);
  await clearHunt(instDir);
  return { restored: back.length };
}

module.exports = { librariesOf, roundsFor, startHunt, answerHunt, togglesBetween, restoreList, loadHunt, saveHunt, clearHunt, switchHunt, stopHunt, HUNT_FILE };
