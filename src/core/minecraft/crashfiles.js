'use strict';
// What the Crash Assistant reads from disk, and what it keeps. Plain Node, no Electron.
//  - findCrashFiles(): the crash report, hs_err_pid*.log and latest.log written during one game session
//  - readCrashTexts(): their text, trimmed to what the analyzer needs (latest.log: the last 2000 lines)
//  - packageIndex(): which mod each Java package and mixin config belongs to, read from the jars once and cached per jar sha1
//  - saveCrash() / loadCrash() / clearCrash(): the last crash's answer, kept in the instance folder until a clean run

const fsp = require('fs/promises');
const path = require('path');
const { openJar } = require('../content/jarfile');
const { readJson, writeJson, hashFile } = require('../util');
const { analyzeCrash, crashSummary, scrub } = require('./crashanalyzer');

const LOG_LINES = 2000;
const MAX_REPORT = 2 * 1024 * 1024;
const HS_LINES = 600; // the summary, the problematic frame and the stack are at the top
const INDEX_VERSION = 1;
const CRASH_FILE = 'crash-assistant.json';

async function newest(dir, test, since) {
  let names;
  try { names = await fsp.readdir(dir); } catch { return null; }
  let best = null;
  for (const n of names) {
    if (!test(n)) continue;
    const p = path.join(dir, n);
    try {
      const st = await fsp.stat(p);
      if (st.isFile() && st.mtimeMs >= since - 2000 && (!best || st.mtimeMs > best.t)) best = { p, t: st.mtimeMs };
    } catch { /* gone */ }
  }
  return best ? best.p : null;
}

/** The files one session left behind (each written at or after `since`, ms). A latest.log from an older session is ignored. */
async function findCrashFiles(gameDir, since = 0) {
  return {
    crashReport: await newest(path.join(gameDir, 'crash-reports'), (n) => /^crash-.*\.txt$/i.test(n), since),
    hsErr: await newest(gameDir, (n) => /^hs_err_pid\d+\.log$/i.test(n), since),
    latestLog: await newest(path.join(gameDir, 'logs'), (n) => n === 'latest.log', since),
  };
}

const tailLines = (text, n) => { const l = text.split(/\r?\n/); return l.slice(-n).join('\n'); };
const headLines = (text, n) => text.split(/\r?\n/).slice(0, n).join('\n');

async function readText(p, max) {
  if (!p) return '';
  try {
    const fh = await fsp.open(p, 'r');
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, max);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size > max ? size - len : 0); // a huge file: its end
      return buf.toString('utf8').replace(/\u0000/g, '');
    } finally { await fh.close(); }
  } catch { return ''; }
}

async function readCrashTexts(files) {
  return {
    crashReport: await readText(files.crashReport, MAX_REPORT),
    hsErr: headLines(await readText(files.hsErr, MAX_REPORT), HS_LINES),
    latestLog: tailLines(await readText(files.latestLog, 16 * 1024 * 1024), LOG_LINES),
  };
}

// ---- the jar package index ----------------------------------------------------------------------

/** One jar's own packages (cut to three parts, e.g. "me.cortex.voxy") and its mixin config files. Nested jars are libraries: skipped. */
function readJarPackages(file) {
  const prefixes = new Set();
  const mixins = [];
  const zip = openJar(file);
  for (const name of zip.names) {
    if (name.endsWith('.class') && !name.startsWith('META-INF/')) {
      const parts = name.split('/').slice(0, -1);
      if (parts.length >= 2) prefixes.add(parts.slice(0, 3).join('.'));
    } else if (!name.includes('/') && /mixin.*\.json$|\.mixins?\.json$/i.test(name)) mixins.push(name);
  }
  return { prefixes: [...prefixes], mixins };
}

const pause = () => new Promise((r) => setImmediate(r));

/**
 * { prefixes: { 'me.cortex.voxy': key }, mixins: { 'voxy.mixins.json': key } } for the turned-on mods, where key is the mod id
 * (or "file:<name>" when the jar has none). A package that two mods share is left out. Reads each jar once: the result is
 * cached per sha1 in <cache>/crash-packages.json. mods: [{ path, fileName, modId, sha1?, enabled }].
 */
async function packageIndex(cacheDir, mods) {
  const cacheFile = path.join(cacheDir, 'crash-packages.json');
  let cache = await readJson(cacheFile, null).catch(() => null);
  if (!cache || cache.version !== INDEX_VERSION) cache = { version: INDEX_VERSION, jars: {} };
  let changed = false;
  const owners = new Map();
  const mixins = {};
  const used = new Set();
  let n = 0;
  for (const m of mods || []) {
    if (m.enabled === false || !m.path || !/\.jar(\.disabled)?$/i.test(m.path)) continue;
    const key = m.modId ? String(m.modId).toLowerCase() : `file:${m.fileName}`;
    let sha1 = m.sha1;
    try { if (!sha1) sha1 = await hashFile(m.path, 'sha1'); } catch { continue; }
    used.add(sha1);
    let entry = cache.jars[sha1];
    if (!entry) {
      try {
        const st = await fsp.stat(m.path);
        entry = st.size > 256 * 1024 * 1024 ? { prefixes: [], mixins: [] } : readJarPackages(m.path);
      } catch { entry = { prefixes: [], mixins: [] }; }
      cache.jars[sha1] = entry;
      changed = true;
      if (++n % 5 === 0) await pause(); // the window stays responsive on a first read
    }
    for (const p of entry.prefixes) {
      const cur = owners.get(p);
      owners.set(p, cur === undefined || cur === key ? key : null);
    }
    for (const x of entry.mixins) mixins[x] = mixins[x] && mixins[x] !== key ? null : key;
  }
  if (changed) {
    for (const k of Object.keys(cache.jars)) if (!used.has(k) && Object.keys(cache.jars).length > 3000) delete cache.jars[k]; // keep it from growing forever
    await writeJson(cacheFile, cache).catch(() => {});
  }
  const prefixes = {};
  for (const [p, key] of owners) if (key) prefixes[p] = key;
  for (const k of Object.keys(mixins)) if (!mixins[k]) delete mixins[k];
  return { prefixes, mixins };
}

// ---- one session ---------------------------------------------------------------------------------

/**
 * Whether a finished session crashed: a non-zero exit, or a crash report / hs_err file written during it. Stopping the game
 * from Junction (killed) is never a crash.
 */
function sessionCrashed({ code, killed, files }) {
  if (killed) return false;
  return (code !== 0 && code !== null && code !== undefined) || Boolean(files?.crashReport || files?.hsErr);
}

/**
 * Reads what one session left behind and works out why it crashed. Fast first (no jars opened); when that isn't sure, the
 * jar package index is read (cached) and it tries again. Everything shown or copied is scrubbed.
 * opts: { gameDir, since, output (lines or text), exitCode, mods (with path, sha1), cacheDir, names, meta: { instanceName, mcVersion, loader } }
 */
async function diagnose({ gameDir, since = 0, output = '', exitCode = null, mods = [], changes = null, cacheDir, names = [], meta = {}, files: known = null }) {
  const files = known || await findCrashFiles(gameDir, since);
  const texts = await readCrashTexts(files);
  const input = { ...texts, output: Array.isArray(output) ? output.slice(-LOG_LINES).join('\n') : String(output || ''), mods, exitCode, changes };
  let r = analyzeCrash(input);
  if (r.confidence !== 'high' && mods.length && cacheDir) {
    const packages = await packageIndex(cacheDir, mods).catch(() => null);
    if (packages) r = analyzeCrash({ ...input, packages });
  }
  const at = Date.now();
  const hide = (x) => scrub(x, { names });
  const rel = (p) => (p ? path.relative(gameDir, p).split(path.sep).join('/') : null);
  return {
    ...r,
    title: hide(r.title),
    short: hide(r.short),
    explanation: hide(r.explanation),
    sentence: r.sentence ? hide(r.sentence) : null,
    evidenceLines: r.evidenceLines.map(hide),
    verdict: {
      ...r.verdict,
      text: hide(r.verdict.text),
      why: r.verdict.why ? hide(r.verdict.why) : null,
      sentence: r.verdict.sentence ? hide(r.verdict.sentence) : null,
      changeText: hide(r.verdict.changeText),
      others: r.verdict.others.map((o) => ({ ...o, why: hide(o.why), changeText: hide(o.changeText) })),
    },
    hadGoodLaunch: Array.isArray(changes),
    at,
    exitCode,
    files: { crashReport: rel(files.crashReport), hsErr: rel(files.hsErr), latestLog: rel(files.latestLog) },
    summary: crashSummary(r, { ...meta, exitCode, when: at, names }),
  };
}

// ---- the last crash, per instance ---------------------------------------------------------------

const crashPath = (instDir) => path.join(instDir, CRASH_FILE);
async function saveCrash(instDir, record) { await writeJson(crashPath(instDir), record); }
async function loadCrash(instDir) { return readJson(crashPath(instDir), null).catch(() => null); }
async function clearCrash(instDir) { await fsp.rm(crashPath(instDir), { force: true }); }

module.exports = { sessionCrashed, diagnose, findCrashFiles, readCrashTexts, readJarPackages, packageIndex, saveCrash, loadCrash, clearCrash, CRASH_FILE };
