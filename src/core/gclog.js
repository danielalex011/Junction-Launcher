'use strict';
// Measures how much memory a game really uses, from Java's own garbage-collection log. Nothing leaves this PC and no game file
// changes: Junction adds logging flags at launch, the JVM writes <game dir>/logs/junction-gc.log, and Junction reads it after
// the game closes.
//
// Flags (checked against the JDK's `java` documentation and by running Junction's own runtimes 8u51, 17, 21 and 25, Dec 2026):
//  - Java 9 and newer: unified logging, `-Xlog:gc:file=...:uptime,level,tags:filecount=2,filesize=8m`. One line per collection:
//      [4.431s][info][gc] GC(1551) Pause Full (System.gc()) 88M->21M(80M) 3.688ms            (G1, Parallel, Serial)
//      [0.447s][info][gc] GC(8) Pause Young (Mixed) (G1 Evacuation Pause) 33M->19M(45M) 1.260ms
//      [4.425s][info][gc] GC(175) Major Collection (System.gc()) 164M(64%)->48M(19%) 0.026s  (ZGC)
//  - Java 8: `-Xloggc:... -XX:+PrintGCDetails -XX:+PrintGCTimeStamps` with rotation (2 files of 8 MB). The file is named
//    junction-gc.log.0.current while the game runs. Formats differ per collector:
//      0.419: [Full GC (System.gc()) [PSYoungGen: ...] [ParOldGen: ...] 5536K->3284K(19968K), [Metaspace: ...], 0.0163219 secs]
//      0.303: [GC pause (G1 Evacuation Pause) (mixed), 0.0012546 secs]   + a later line "   [Eden: ... Heap: 4399.0K(8192.0K)->2262.0K(8192.0K)]"
//      0.314: [Full GC (System.gc()) 0.314: [CMS: 4273K->2554K(5504K), 0.0052724 secs] 5779K->2554K(7936K), [Metaspace: ...]
//  Relative paths: the game starts in its own folder, and "C:\..." would clash with -Xlog's colons.
//  Running out of memory is NOT in the GC log (the heap is freed while the error unwinds): it comes from the game's output.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const LOG_NAME = 'junction-gc.log';
const LOG_REL = `logs/${LOG_NAME}`;
const MAX_READ = 24 * 1024 * 1024;
const MIN_SESSION_MIN = 3; // shorter sessions don't load a world long enough to tell
const KEEP_SESSIONS = 5;

/** The JVM flags that turn GC logging on for this Java: { args, why } (why = the reason when args is empty). */
function gcLogPlan(javaMajor, { userArgs = '', vendor = '' } = {}) {
  const major = Number(javaMajor) || 0;
  if (!major) return { args: [], why: 'the Java version is unknown' };
  if (major < 8) return { args: [], why: `Java ${major} is older than 8` };
  if (/openj9|\bj9\b|ibm/i.test(vendor)) return { args: [], why: 'OpenJ9 / IBM Java uses other flags' }; // a wrong one stops Java from starting
  if (/-Xlog:[^\s]*gc|-Xloggc|-verbose:gc|PrintGC/i.test(String(userArgs))) return { args: [], why: 'the JVM arguments already turn on GC logging' }; // theirs stays theirs
  if (major === 8) {
    return { args: [`-Xloggc:${LOG_REL}`, '-XX:+PrintGCDetails', '-XX:+PrintGCTimeStamps', '-XX:+UseGCLogFileRotation', '-XX:NumberOfGCLogFiles=2', '-XX:GCLogFileSize=8M'], why: null };
  }
  return { args: [`-Xlog:gc:file=${LOG_REL}:uptime,level,tags:filecount=2,filesize=8m`], why: null };
}

/** The flags alone, or [] when it can't be done safely. */
const gcLogArgs = (javaMajor, opts) => gcLogPlan(javaMajor, opts).args;

async function logFiles(gameDir) {
  const dir = path.join(gameDir, 'logs');
  const names = (await fsp.readdir(dir).catch(() => [])).filter((n) => n === LOG_NAME || n.startsWith(`${LOG_NAME}.`));
  const stats = await Promise.all(names.map(async (n) => ({ f: path.join(dir, n), st: await fsp.stat(path.join(dir, n)).catch(() => null) })));
  return stats.filter((s) => s.st?.isFile()).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
}

/** Removes the last session's log before a launch, so every session starts with its own. */
async function clearGcLog(gameDir) {
  await fsp.mkdir(path.join(gameDir, 'logs'), { recursive: true });
  for (const { f } of await logFiles(gameDir)) await fsp.rm(f, { force: true }).catch(() => {});
}

/** This session's log (rotated parts in order), or ''. */
async function readGcLog(gameDir) {
  let out = '';
  for (const { f, st } of await logFiles(gameDir)) {
    if (out.length + st.size > MAX_READ) break;
    out += `${await fsp.readFile(f, 'utf8').catch(() => '')}\n`;
  }
  return out;
}

const UNIT = { B: 1 / (1024 * 1024), K: 1 / 1024, M: 1, G: 1024 };
const mb = (n, u) => Number(n) * (UNIT[String(u).toUpperCase()] ?? 1);
const SIZE = '(\\d+(?:\\.\\d+)?)([BKMG])';
const TRANSITION = new RegExp(`${SIZE}->${SIZE}\\(${SIZE}\\)`, 'g'); // 5536K->3284K(19968K)
const ZGC_TRANSITION = /(\d+(?:\.\d+)?)([BKMG])\(\d+%\)->(\d+(?:\.\d+)?)([BKMG])\(\d+%\)/; // 164M(64%)->48M(19%)
const G1_HEAP = new RegExp(`Heap: ${SIZE}\\(${SIZE}\\)->${SIZE}\\(${SIZE}\\)`); // Heap: 4399.0K(8192.0K)->2262.0K(8192.0K)

/**
 * The numbers that matter from one GC log:
 * { format, collections, oldCollections, pressureCollections, peakAfterOldMB, peakAfterAnyMB, pauseMs, spanS, maxHeapMB }.
 * "Old" = a full collection, a G1 mixed one or a ZGC major/whole-heap cycle: what is left after those is what the game needs.
 * "Pressure" = full collections the heap forced (not the game asking with System.gc(); G1 mixed and ZGC majors are routine), or ZGC allocation stalls.
 */
function parseGcLog(text) {
  const r = { format: null, collections: 0, oldCollections: 0, pressureCollections: 0, peakAfterOldMB: null, peakAfterAnyMB: null, pauseMs: 0, spanS: 0, maxHeapMB: null };
  const seen = new Set();
  const note = (afterMB, old, pressure) => {
    if (!Number.isFinite(afterMB)) return;
    r.collections += 1;
    r.peakAfterAnyMB = Math.max(r.peakAfterAnyMB ?? 0, afterMB);
    if (old) {
      r.oldCollections += 1;
      if (pressure) r.pressureCollections += 1;
      r.peakAfterOldMB = Math.max(r.peakAfterOldMB ?? 0, afterMB);
    }
  };
  let pending = null; // Java 8 G1: the sizes come on a later "Heap:" line
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trimEnd();
    const uni = /^\[(\d+(?:\.\d+)?)s\](?:\[[^\]]*\])*\s*GC\((\d+)\)\s+(.*)$/.exec(line);
    if (uni) {
      r.format = 'unified';
      r.spanS = Math.max(r.spanS, Number(uni[1]));
      const body = uni[3];
      if (/^Pause (Remark|Cleanup)|^Concurrent/.test(body)) { const p = /([\d.]+)ms\s*$/.exec(body); if (p) r.pauseMs += Number(p[1]); continue; }
      const old = /^Pause Full|\(Mixed\)|^Major Collection|^Garbage Collection/.test(body);
      const pressure = (/^Pause Full/.test(body) && !/System\.gc\(\)/.test(body)) || /Allocation Stall/.test(body);
      const z = ZGC_TRANSITION.exec(body);
      const t = z ? null : [...body.matchAll(TRANSITION)].pop();
      if (!z && !t) continue; // a cycle's start line (ZGC), or something without sizes
      if (seen.has(uni[2])) continue;
      seen.add(uni[2]);
      note(z ? mb(z[3], z[4]) : mb(t[3], t[4]), old, pressure);
      const p = /^Pause .*?([\d.]+)ms\s*$/.exec(body);
      if (p) r.pauseMs += Number(p[1]);
      continue;
    }
    const flags = /CommandLine flags:.*-XX:MaxHeapSize=(\d+)/.exec(line);
    if (flags) { r.maxHeapMB = Math.round(Number(flags[1]) / 1048576); r.format = r.format || 'legacy'; continue; }
    const leg = /^(?:\S+: )?(\d+\.\d+): \[(Full GC|GC)\b(.*)$/.exec(line);
    if (leg) {
      r.format = 'legacy';
      r.spanS = Math.max(r.spanS, Number(leg[1]));
      const rest = leg[3];
      const secs = [...rest.matchAll(/, ([\d.]+) secs\]/g)].pop();
      if (secs) r.pauseMs += Number(secs[1]) * 1000;
      if (/CMS (Initial Mark|Final Remark)|\(remark\)|\(cleanup\)|concurrent/i.test(rest)) { pending = null; continue; }
      const old = leg[2] === 'Full GC' || /\(mixed\)/.test(rest);
      const pressure = leg[2] === 'Full GC' && !/System\.gc\(\)/.test(rest);
      const t = [...rest.replace(/\[Metaspace:[^\]]*\]/g, '').matchAll(TRANSITION)].pop();
      if (t) { pending = null; note(mb(t[3], t[4]), old, pressure); } else { pending = { old, pressure }; }
      continue;
    }
    const heap = pending && G1_HEAP.exec(line);
    if (heap) { note(mb(heap[5], heap[6]), pending.old, pending.pressure); pending = null; }
  }
  for (const k of ['peakAfterOldMB', 'peakAfterAnyMB']) if (r[k] !== null) r[k] = Math.round(r[k]);
  r.pauseMs = Math.round(r.pauseMs);
  return r;
}

/** Lines in the game's output that mean the heap ran out. */
const OOM_LINE = /java\.lang\.OutOfMemoryError(?!: (Metaspace|Direct buffer|unable to create))/;

/**
 * One session in a few numbers, for instance.json. null when there is nothing to go on (too short, no log).
 * `peakMB`: the most still in use after an old collection, or (no old collection happened) after any collection, an upper bound.
 */
function sessionSummary(parsed, { minutes, xmxMB, javaMajor = null, jarMB = null, oom = false, at = Date.now() }) {
  const measured = minutes >= MIN_SESSION_MIN && parsed?.collections > 0;
  if (!measured) {
    // Too short or no log: only worth keeping when it ran out of memory (that can happen while a big pack loads).
    return oom ? { at, minutes: Math.round(minutes || 0), xmxMB, javaMajor, jarMB, peakMB: null, basis: null, collections: 0, oldPerMin: 0, pauseShare: 0, oom: true, thrashing: false } : null;
  }
  const peakMB = parsed.peakAfterOldMB ?? parsed.peakAfterAnyMB;
  const oldPerMin = parsed.pressureCollections / minutes;
  const pauseShare = Math.min(1, parsed.pauseMs / (minutes * 60000));
  return {
    at, minutes: Math.round(minutes), xmxMB, javaMajor, jarMB,
    peakMB, basis: parsed.peakAfterOldMB !== null ? 'old' : 'young',
    collections: parsed.collections, oldPerMin: Math.round(oldPerMin * 100) / 100, pauseShare: Math.round(pauseShare * 1000) / 1000,
    oom: Boolean(oom),
    // Full collections forced by a full heap, again and again, or the game standing still for collections a lot of the time.
    thrashing: (parsed.pressureCollections >= 5 && oldPerMin >= 1) || pauseShare >= 0.15,
  };
}

/**
 * After the game closed: reads the log and returns { session, why }. session is null when nothing is worth keeping,
 * and why always says what happened, for Junction's memory log (logs/memory.log in the data folder).
 */
async function finishSession(gameDir, { logging = true, notLogged = null, minutes, xmxMB, javaMajor = null, jarMB = null, oom = false, at = Date.now() }) {
  const played = `${Math.round(minutes * 10) / 10} min`;
  if (!logging) {
    const s = sessionSummary(null, { minutes, xmxMB, javaMajor, jarMB, oom, at });
    return { session: s, why: `not measured: GC logging was off (${notLogged || 'unknown reason'})${s ? '; kept because it ran out of memory' : ''}` };
  }
  const text = await readGcLog(gameDir);
  const parsed = parseGcLog(text);
  const s = sessionSummary(parsed, { minutes, xmxMB, javaMajor, jarMB, oom, at });
  if (s?.peakMB) return { session: s, why: `measured: ${played}, up to ${s.peakMB} MB in use after cleanup of ${xmxMB} MB, ${s.collections} collections${s.oom ? ', ran out of memory' : ''}${s.thrashing ? ', constant collections' : ''}` };
  const reason = !text.trim() ? 'no GC log was written'
    : !parsed.collections ? 'the GC log has no collections'
      : minutes < MIN_SESSION_MIN ? `played ${played}, under ${MIN_SESSION_MIN} minutes says too little` : 'nothing usable in the GC log';
  return { session: s, why: `not measured: ${reason}${s ? '; kept because it ran out of memory' : ''}` };
}

/** The stored list with this session added: newest last, at most five. */
const addSession = (list, s) => (s ? [...(Array.isArray(list) ? list : []), s].slice(-KEEP_SESSIONS) : (list || []));

module.exports = { gcLogPlan, gcLogArgs, finishSession, clearGcLog, readGcLog, parseGcLog, sessionSummary, addSession, OOM_LINE, LOG_NAME, LOG_REL, MIN_SESSION_MIN, KEEP_SESSIONS };
