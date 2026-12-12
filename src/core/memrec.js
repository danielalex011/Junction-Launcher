'use strict';
// Memory recommendations per instance. Reads the pack author's own limits from files only (never runs anything from the pack),
// measures what the game really used (gclog.js) once it has two sessions, before that estimates from the size of the mods,
// and keeps the result inside the pack's own range and what this PC can spare.
//
// Formats:
//  - Memory Settings mod: config/memorysettings.json (checked against a real Prominence II install): minimumClient / maximumClient
//    (MB, each stored as {"maximumClient": 12512}), howtolink, disableWarnings, recommendedMemory["memory values"] = ["systemMB:recommendedMB", ...].
//  - Modpack Configuration Checker and MemoryTester: their config files and key names could NOT be confirmed from the mods' own pages
//    (MemoryTester says config/MemoryTester with RecommendedMemoryAllocation; Config Checker says nothing). So those two are read
//    leniently: any "key = value" / "key": value line in a matching file, units guessed (a small number is GB, a big one MB).
//  - CurseForge manifest: no recommended-RAM field could be confirmed; `pack.recommendedRamMB` is used when an install stored one.
const fs = require('fs');
const path = require('path');
const { shortReason, shortText } = require('./gclog');

const GB = 1024;
const STEP = 512;
const MAX_FILE = 256 * 1024; // config files are small; anything bigger is not one

const round = (mb) => Math.round(mb / STEP) * STEP;
const gbText = (mb) => {
  const gb = Math.round((mb / GB) * 100) / 100;
  return `${Number.isInteger(gb) ? gb : String(gb)} GB`;
};
const pcText = (totalMB) => `${Math.max(1, Math.ceil(totalMB / GB - 0.05))} GB`;

async function readText(file) {
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    return await fs.promises.readFile(file, 'utf8');
  } catch { return null; }
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
/** A bare number from a config: up to 64 means GB, above means MB. */
const guessMB = (n) => (n == null ? null : Math.round(n <= 64 ? n * GB : n));
const unwrap = (v, key) => (v && typeof v === 'object' && !Array.isArray(v) ? v[key] : v);
const httpUrl = (s) => (typeof s === 'string' && /^https?:\/\/[^\s]+$/i.test(s.trim()) ? s.trim() : null);

/** Memory Settings mod: "system:recommended" pairs -> the recommended amount for `totalMB`, interpolated between rows. */
function tableRecommend(table, totalMB) {
  const rows = (Array.isArray(table) ? table : []).map((r) => String(r).split(':').map(Number))
    .filter((p) => p.length === 2 && p.every((x) => Number.isFinite(x) && x > 0)).sort((a, b) => a[0] - b[0]);
  if (!rows.length || !(totalMB > 0)) return null;
  if (totalMB <= rows[0][0]) return rows[0][1];
  const last = rows[rows.length - 1];
  if (totalMB >= last[0]) return last[1];
  const i = rows.findIndex((r) => r[0] >= totalMB);
  const [x0, y0] = rows[i - 1];
  const [x1, y1] = rows[i];
  return Math.round(y0 + ((y1 - y0) * (totalMB - x0)) / (x1 - x0));
}

function parseMemorySettings(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const min = num(unwrap(j.minimumClient, 'minimumClient'));
  const max = num(unwrap(j.maximumClient, 'maximumClient'));
  if (!min && !max) return null;
  const rec = j.recommendedMemory;
  return {
    source: 'memorysettings', via: 'Memory Settings',
    minMB: min ? Math.round(min) : null, maxMB: max ? Math.round(max) : null,
    table: Array.isArray(rec?.['memory values']) ? rec['memory values'].map(String).slice(0, 64) : [],
    guideUrl: httpUrl(unwrap(j.howtolink, 'howtolink')),
    warningsOff: unwrap(j.disableWarnings, 'disableWarnings') === true,
  };
}

/** Finds `key = value` / `"key": value` / `key: value` for a key whose name matches `re`; the first number found. */
function lenientNumber(text, re) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^[\s"'#]*([A-Za-z_][\w.\- ]*?)["']?\s*[:=]\s*"?(\d+(?:\.\d+)?)"?\s*,?\s*$/.exec(line);
    if (m && re.test(m[1])) return Number(m[2]);
  }
  return null;
}

function parseMemoryTester(text) {
  const rec = guessMB(lenientNumber(text, /^recommendedmemoryallocation$/i));
  return rec ? { source: 'memorytester', via: 'MemoryTester', minMB: null, maxMB: null, recommendedMB: rec, table: [], guideUrl: null, warningsOff: false } : null;
}

function parseConfigChecker(text) {
  const req = guessMB(lenientNumber(text, /(required|minimum|min)\w*(ram|mem)|(ram|mem)\w*(required|minimum|min)/i));
  const rec = guessMB(lenientNumber(text, /recommend\w*(ram|mem)|(ram|mem)\w*recommend/i));
  if (!req && !rec) return null;
  return { source: 'configchecker', via: 'Modpack Configuration Checker', minMB: req, maxMB: null, recommendedMB: rec, table: [], guideUrl: null, warningsOff: false };
}

/** What the pack author says about memory, or null. Only reads files in the instance's own config folder. */
async function readPackMemory(gameDir, inst = null) {
  const cfg = path.join(gameDir, 'config');
  const ms = await readText(path.join(cfg, 'memorysettings.json'));
  if (ms) { const r = parseMemorySettings(ms); if (r) return r; }
  let names = [];
  try { names = await fs.promises.readdir(cfg); } catch { /* no config yet */ }
  for (const n of names) {
    if (/^(modpack[-_ ]?)?config(uration)?[-_ ]?checker/i.test(n)) {
      const t = await readText(path.join(cfg, n));
      const r = t && parseConfigChecker(t);
      if (r) return r;
    }
  }
  let testerFiles = [];
  try { testerFiles = await fs.promises.readdir(path.join(cfg, 'MemoryTester')); } catch { /* none */ }
  for (const n of testerFiles) {
    const t = await readText(path.join(cfg, 'MemoryTester', n));
    const r = t && parseMemoryTester(t);
    if (r) return r;
  }
  const ram = num(inst?.pack?.recommendedRamMB);
  if (ram) return { source: 'manifest', via: 'the modpack file', minMB: null, maxMB: null, recommendedMB: Math.round(ram), table: [], guideUrl: null, warningsOff: false };
  return null;
}

/**
 * The most this PC can give: at least 4 GB stays free for Windows and everything else, and never over 75 %.
 * 8 GB PC -> 4 GB, 12 GB -> 8 GB, 16 GB -> 12 GB, 32 GB -> 24 GB. (Up to 16 GB the 4 GB rule is the one that applies.)
 */
function pcCap(totalMB) {
  const t = Number(totalMB) || 0;
  if (!t) return 8 * GB;
  const cap = Math.min(t * 0.75, t - 4 * GB);
  return Math.max(2 * GB, Math.floor(cap / STEP) * STEP);
}

/**
 * Junction's first guess, before anything was measured. The size of the mod jars says more than their count: a 50 KB library
 * and an 80 MB content mod are both "one mod", but only the second fills memory with blocks, models and textures.
 * Thresholds from real installs (Dec 2026): Fabulously Optimized ~180 MB of jars runs well on 4 GB; packs of 750–1000 MB
 * (ATM11, Arcadia Shadowfall, Fantasy RPG) ask for about 8 GB; Prominence II (~1.25 GB) and ATM10 (~1.4 GB) for 10 GB or more.
 *   no mods -> 3 GB, < 200 MB -> 4 GB, < 500 MB -> 6 GB, < 1000 MB -> 8 GB, < 1500 MB -> 10 GB, more -> 12 GB.
 * Shader packs add 1 GB. High-resolution resource packs in use add 1 GB at 128x and 2 GB at 256x or more (bigger texture atlases).
 * Without jar sizes, the mod count is the fallback: <= 50 -> 4 GB, <= 150 -> 6 GB, <= 300 -> 8 GB, more -> 9 GB.
 */
function estimateMB({ mods = 0, jarMB = null, shaders = 0, hiResPx = 0 }) {
  let mb;
  if (Number.isFinite(jarMB) && jarMB >= 0 && mods > 0) {
    mb = jarMB < 200 ? 4 * GB : jarMB < 500 ? 6 * GB : jarMB < 1000 ? 8 * GB : jarMB < 1500 ? 10 * GB : 12 * GB;
  } else {
    mb = mods <= 0 ? 3 * GB : mods <= 50 ? 4 * GB : mods <= 150 ? 6 * GB : mods <= 300 ? 8 * GB : 9 * GB;
  }
  if (shaders > 0) mb += GB;
  if (hiResPx >= 256) mb += 2 * GB;
  else if (hiResPx >= 128) mb += GB;
  return mb;
}

/** "Faithful 128x.zip" -> 128; a big pack without a size in its name counts by its size. 0 = ordinary. */
function packResolution(name, bytes = 0) {
  const m = /(?:^|[^\d])(\d{2,4})\s*x(?:\d{2,4})?(?![a-z])/i.exec(String(name));
  const byName = m ? Number(m[1]) : 0;
  const bySize = bytes >= 400 * 1024 * 1024 ? 256 : bytes >= 150 * 1024 * 1024 ? 128 : 0;
  return Math.max(byName >= 16 && byName <= 4096 ? byName : 0, bySize);
}

/** What is installed, for the estimate: { mods, jarMB, shaders, hiResPx }. Reads names and sizes only. */
async function scanInstance(gameDir) {
  const list = async (dir) => fs.promises.readdir(path.join(gameDir, dir), { withFileTypes: true }).catch(() => []);
  const size = async (dir, n) => (await fs.promises.stat(path.join(gameDir, dir, n)).catch(() => null))?.size || 0;
  const jars = (await list('mods')).filter((e) => e.isFile() && /\.jar$/i.test(e.name)); // turned-off mods end in .disabled
  let bytes = 0;
  for (const j of jars) bytes += await size('mods', j.name);
  const shaders = (await list('shaderpacks')).filter((e) => !/\.txt$/i.test(e.name)).length;
  // Only the resource packs that are turned on count: options.txt says resourcePacks:["vanilla","file/Pack 128x.zip"]
  let active = null;
  const opts = await readText(path.join(gameDir, 'options.txt'));
  const line = opts && /^resourcePacks:(.*)$/m.exec(opts);
  if (line) { try { active = JSON.parse(line[1]).filter((p) => String(p).startsWith('file/')).map((p) => String(p).slice(5)); } catch { /* odd line: treat as none */ } }
  let hiResPx = 0;
  for (const name of active || []) hiResPx = Math.max(hiResPx, packResolution(name, await size('resourcepacks', name)));
  return { mods: jars.length, jarMB: Math.round(bytes / 1048576), shaders, hiResPx };
}

const HEADROOM = 1.3;
const NEED_SESSIONS = 2;

/** How many sessions count toward the measurement so far (same rules as measuredNeed), at most NEED_SESSIONS. */
function sessionsMeasured(sessions, { jarMB = null } = {}) {
  const fits = (s) => !(Number.isFinite(jarMB) && Number.isFinite(s.jarMB) && jarMB > 0 && Math.abs(s.jarMB - jarMB) > Math.max(50, jarMB * 0.25));
  return Math.min(NEED_SESSIONS, (Array.isArray(sessions) ? sessions : []).filter((s) => fits(s) && Number(s.peakMB) > 0).length);
}

/** What the estimate is based on, in one short phrase: "1.1 GB of mods, shaders", "345 mods", "vanilla, a 128x resource pack". */
function estimateBasis({ mods = 0, jarMB = null, shaders = 0, hiResPx = 0 }) {
  const size = (mb) => (mb >= 1000 ? `${(mb / 1024).toFixed(1).replace(/\.0$/, '')} GB` : `${Math.max(1, Math.round(mb))} MB`);
  const main = mods <= 0 ? 'vanilla' : Number.isFinite(jarMB) && jarMB >= 0 ? `${size(jarMB)} of mods` : `${mods} mod${mods === 1 ? '' : 's'}`;
  return [main, shaders > 0 ? 'shaders' : null, hiResPx >= 128 ? `a ${hiResPx}x resource pack` : null].filter(Boolean).join(', ');
}
const ceilStep = (mb) => Math.ceil(mb / STEP) * STEP;

/**
 * From the last sessions' GC logs (gclog.js): what the game needed, plus about 30 % room. null until two sessions were measured.
 * Sessions from before a big change in the mods (jar size off by more than a quarter) are left out.
 * @returns {null | { mb, sessions, needMB, more: boolean, less: boolean }}
 */
function measuredNeed(sessions, { jarMB = null } = {}) {
  const fits = (s) => !(Number.isFinite(jarMB) && Number.isFinite(s.jarMB) && jarMB > 0 && Math.abs(s.jarMB - jarMB) > Math.max(50, jarMB * 0.25));
  const recent = (Array.isArray(sessions) ? sessions : []).filter(fits);
  const measured = recent.filter((s) => Number(s.peakMB) > 0);
  if (measured.length < NEED_SESSIONS) return null;
  const needMB = Math.max(...measured.map((s) => s.peakMB));
  let mb = ceilStep(needMB * HEADROOM);
  // More than it had only on real evidence (gclog.shortReason): a thrown OutOfMemoryError, full collections that freed little,
  // or still over 85 % full after cleanup. Busy young/mixed collections are not evidence. Sessions saved before Dec 2026 carry an
  // older "thrashing" flag that also fired on G1's concurrent marking: it is ignored and the reason worked out again.
  const reasonOf = (s) => (s.short !== undefined ? s.short : shortReason({ ...s, basis: s.basis, tightFulls: 0 }));
  const order = ['oom', 'full-gcs', 'near-limit'];
  const worst = recent.map((s) => ({ s, r: reasonOf(s) })).filter((x) => x.r).sort((a, b) => order.indexOf(a.r) - order.indexOf(b.r))[0];
  const more = Boolean(worst);
  if (more) {
    const had = Math.max(...recent.map((s) => Number(s.xmxMB) || 0));
    mb = Math.max(mb, ceilStep(had * 1.25), had + GB);
  }
  const less = !more && measured.every((s) => s.xmxMB && s.peakMB <= s.xmxMB / 2);
  return { mb: Math.max(2 * GB, mb), sessions: measured.length, needMB, more, less, shortWhy: worst ? shortText({ ...worst.s, short: worst.r }) : null };
}

/**
 * @param {{ pack?: object|null, mods?: number, shaders?: number, resourcePacks?: number, totalMB: number, name?: string }} o
 * @returns {{ mb: number, source: 'pack'|'estimate', label: string, reason: string, minMB: number|null, maxMB: number|null,
 *             guideUrl: string|null, warningsOff: boolean, pcShort: boolean, cap: number }}
 */
function recommend({ pack = null, mods = 0, jarMB = null, shaders = 0, hiResPx = 0, sessions = null, totalMB, name = 'This pack' }) {
  const cap = pcCap(totalMB);
  const pc = totalMB ? ` · your PC has ${pcText(totalMB)}` : '';
  const hasRange = pack && (pack.minMB || pack.maxMB || pack.recommendedMB || pack.table?.length);
  const m = measuredNeed(sessions, { jarMB });
  // Until two sessions are measured, the source line says how far along that is.
  const progressText = m ? null : `${sessionsMeasured(sessions, { jarMB })} of ${NEED_SESSIONS} sessions measured`;
  const progress = progressText ? ` · ${progressText}` : '';
  if (m) {
    // What the game really used comes first; the pack's own range and the PC still set the limits.
    const lo = hasRange ? pack.minMB || 0 : 0;
    const hi = hasRange ? pack.maxMB || Infinity : Infinity;
    let mb = Math.min(Math.max(m.mb, lo ? ceilStep(lo) : 0), hi, cap);
    mb = Math.floor(mb / STEP) * STEP; // the pack's maximum is not always a whole step
    const pcShort = Boolean((lo && cap < lo) || (m.more && cap < m.mb));
    const bits = [`Recommended ${gbText(mb)}`, `used up to ${gbText(m.needMB)} after cleanup, plus room to spare`];
    if (m.more) bits.push(pcShort ? `${m.shortWhy}, and this PC can't give more` : `${m.shortWhy}, so more`);
    else if (m.less) bits.push('it never used more than half of what it had, so less');
    if (hasRange && pack.maxMB) bits.push(`${name} allows up to ${gbText(pack.maxMB)}`);
    if (lo) bits.push(`needs at least ${gbText(lo)}`);
    return {
      mb, source: 'measured', label: `Measured from your last ${m.sessions} sessions`, basis: `Measured from your last ${m.sessions} sessions`, progress: null, reason: bits.join(' · ') + pc,
      minMB: hasRange ? pack.minMB || null : null, maxMB: hasRange ? pack.maxMB || null : null, guideUrl: hasRange ? pack.guideUrl || null : null,
      warningsOff: Boolean(hasRange && pack.warningsOff), pcShort, cap, packRange: Boolean(hasRange), measured: m,
    };
  }
  if (hasRange) {
    const fromTable = tableRecommend(pack.table, totalMB);
    let want = fromTable || pack.recommendedMB || pack.minMB || pack.maxMB;
    const lo = pack.minMB || 0;
    const hi = pack.maxMB || Infinity;
    want = Math.min(hi, Math.max(lo, want));
    let mb = Math.min(round(want), cap);
    mb = Math.min(mb, hi);
    const pcShort = Boolean(lo && cap < lo);
    if (!pcShort && lo && mb < lo) mb = Math.ceil(lo / STEP) * STEP;
    const bits = [`Recommended ${gbText(mb)}`];
    if (pack.maxMB) bits.push(`${name} allows up to ${gbText(pack.maxMB)}`);
    if (lo) bits.push(`needs at least ${gbText(lo)}`);
    return {
      mb, source: 'pack', label: `From the pack's settings${progress}`, basis: "From the pack's settings", progress: progressText, reason: bits.join(' · ') + pc,
      minMB: pack.minMB || null, maxMB: pack.maxMB || null, guideUrl: pack.guideUrl || null, warningsOff: Boolean(pack.warningsOff), pcShort, cap,
    };
  }
  const base = estimateMB({ mods, jarMB, shaders, hiResPx });
  const mb = Math.min(base, cap, 12 * GB);
  // The same phrase in the source line (instance settings, Settings → Memory) and the reason, so both say what the number is from.
  const source = `Junction's estimate (${estimateBasis({ mods, jarMB, shaders, hiResPx })})`;
  return {
    mb, source: 'estimate', label: `${source}${progress}`, basis: source, progress: progressText,
    reason: `Recommended ${gbText(mb)}${pc}`, // the source line under it (label) says what it's from, as for a pack
    minMB: null, maxMB: null, guideUrl: null, warningsOff: false, pcShort: false, cap,
  };
}

/** 'recommended' (modpacks), 'default' (others) or 'custom'. An instance that already has its own amount stays custom. */
function memoryMode(inst) {
  if (['recommended', 'default', 'custom'].includes(inst?.memoryMode)) return inst.memoryMode;
  if (Number(inst?.memoryMax) > 0) return 'custom';
  return inst?.pack ? 'recommended' : 'default';
}

/** The maximum memory (MB) this instance launches with. */
function effectiveMB(inst, rec, defaultMB) {
  const mode = memoryMode(inst);
  if (mode === 'recommended' && rec) return rec.mb;
  if (mode === 'custom' && Number(inst.memoryMax) > 0) return Number(inst.memoryMax);
  return defaultMB;
}

/**
 * Before launch: is the allocation outside the pack's own range (the one its in-game warning screen uses)?
 * @returns {null | { mb: number, problem: 'high'|'low', limitMB: number, recommendedMB: number }}
 */
function checkAllocation(inst, rec, defaultMB) {
  if (!rec || !(rec.source === 'pack' || rec.packRange) || rec.warningsOff || inst?.memoryWarnOff) return null;
  const mb = effectiveMB(inst, rec, defaultMB);
  if (rec.maxMB && mb > rec.maxMB) return { mb, problem: 'high', limitMB: rec.maxMB, recommendedMB: rec.mb };
  if (rec.minMB && mb < rec.minMB) return { mb, problem: 'low', limitMB: rec.minMB, recommendedMB: rec.mb };
  return null;
}

// ----- JVM argument presets, checked against the instance's Java
const JVM_PRESETS = [
  { id: 'zgc', label: 'Generational ZGC', args: '-XX:+UseZGC -XX:+ZGenerational', minJava: 21, hint: 'Low pause times for big packs.' },
  {
    id: 'g1', label: 'Tuned G1', minJava: 8, hint: 'Well-known G1 flags for modded play.',
    args: '-XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4 -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90 -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 -XX:+PerfDisableSharedMem -XX:MaxTenuringThreshold=1',
  },
];

/** Each preset with whether it works on this Java (`javaMajor`) and, if not, why. */
function presetsFor(javaMajor) {
  const j = Number(javaMajor) || 0;
  return JVM_PRESETS.map((p) => {
    const ok = !j || j >= p.minJava;
    return { ...p, ok, reason: ok ? null : `Needs Java ${p.minJava} or newer. This instance uses Java ${j}.` };
  });
}

/** Can these arguments be applied on this Java? Used before a preset is applied. */
function checkPreset(presetId, javaMajor) {
  const p = presetsFor(javaMajor).find((x) => x.id === presetId);
  if (!p) return { ok: false, reason: 'Unknown preset.' };
  return { ok: p.ok, reason: p.reason };
}

module.exports = {
  readPackMemory, parseMemorySettings, parseMemoryTester, parseConfigChecker, tableRecommend, pcCap, estimateMB, recommend, scanInstance, packResolution, measuredNeed, sessionsMeasured, estimateBasis,
  memoryMode, effectiveMB, checkAllocation, presetsFor, checkPreset, JVM_PRESETS, gbText, pcText,
};
