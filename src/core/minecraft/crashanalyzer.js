'use strict';
// The Crash Assistant's brain: reads what a crashed game left behind (crash report, latest.log, hs_err_pid*.log, the
// output Junction captured) and says in plain words what most likely went wrong, which mods are involved and what to do.
// Pure functions: no files, no network, no Electron. crashfiles.js gathers the texts and the jar package index.
//
//   analyzeCrash({ crashReport, latestLog, hsErr, output, mods, packages, loader, javaMajor })
//     -> { cause, title, short, explanation, modIds[], mods[], fixes[], evidenceLines[], confidence, details }
//
// Every pattern below was checked against real files (Junction's own instances, plus crash reports and logs from the
// Modrinth App and CurseForge folders on the maintainer's PC). A pattern that no real file showed is marked UNVERIFIED.
// Lesson from the real logs: errors that look fatal are often harmless (a FATAL mixin line in a 35-minute session, a
// broken resource-pack zip, thousands of MalformedJsonException lines). So the crash report and the end of the log are
// read first ("the crash zone"), and only loader messages that are printed when loading stops are looked for everywhere.

const LOG_TAIL = 300; // lines at the end of latest.log / the output that count as "where it crashed"
const MAX_EVIDENCE = 10;

// ---- text helpers ----------------------------------------------------------------------------------

const linesOf = (t) => (t ? String(t).replace(/\r/g, '').split('\n') : []);
const clean = (s) => String(s || '').replace(/§[0-9a-fk-or]/gi, '').replace(/Â/g, ''); // Minecraft colour codes in NeoForge messages
const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Hides what must never be shown or copied: the user's name in paths, access tokens, session ids, UUIDs, the player name.
 * names: extra words to hide wherever they stand alone (the Windows user name, the player name).
 */
function scrub(text, { names = [] } = {}) {
  let s = String(text ?? '');
  s = s.replace(/([A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+)[^\\/\s'"<>|:]+/gi, '$1<user>');
  s = s.replace(/(^|[\s'"=(\[])(\/(?:home|Users)\/)[^/\s'"]+/g, '$1$2<user>');
  // "--xuid 123" (Junction, Fabric) and "--xuid, 123" (NeoForge prints the arguments as a list; real latest.log)
  s = s.replace(/(--(?:accessToken|session|uuid|xuid|clientId|username)(?:,|=)?\s*)(?!<)[^\s,\]]+/gi, '$1<hidden>');
  s = s.replace(/\btoken:[^\s:]+(?::[^\s]+)?/gi, 'token:<hidden>'); // "Session ID is token:<token>:<uuid>"
  s = s.replace(/((?:access[_-]?token|auth[_-]?token|session[_-]?id)["']?\s*[:=]\s*["']?)[^\s"'&,;}]{4,}/gi, '$1<hidden>');
  s = s.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <hidden>');
  s = s.replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '<token>'); // a JWT (Minecraft access tokens are JWTs)
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
  s = s.replace(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/gi, '<uuid>');
  s = s.replace(/(Setting user:\s*)\S+/g, '$1<player>');
  for (const n of names) {
    if (!n || String(n).length < 3) continue;
    const esc = String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(new RegExp(`(?<![\\w])${esc}(?![\\w])`, 'g'), '<user>');
  }
  return s;
}

/** Java's class file version -> the Java release that reads it (52 = Java 8, 61 = 17, 65 = 21, 69 = 25). */
const javaForClassVersion = (v) => Math.round(Number(v)) - 44;

const { foldModId, modName } = require('../content/modnames');

// ---- mods ------------------------------------------------------------------------------------------

/** Finds an installed mod by mod id, then by name, then by file name. mods: the instance's mod list. */
function findMod(mods, { id, name, file } = {}) {
  const list = Array.isArray(mods) ? mods : [];
  if (id && String(id).startsWith('file:')) { file = String(id).slice(5); id = null; } // the package index's key for a jar without a mod id
  if (file) {
    const f = String(file).toLowerCase().replace(/\.disabled$/, '');
    const hit = list.find((m) => String(m.fileName || '').toLowerCase().replace(/\.disabled$/, '') === f);
    if (hit) return hit;
  }
  if (id) {
    const lid = String(id).toLowerCase();
    const hit = list.find((m) => String(m.modId || '').toLowerCase() === lid);
    if (hit) return hit;
  }
  for (const n of [name, id]) {
    const p = plain(n);
    if (p.length < 3) continue;
    const hit = list.find((m) => plain(m.title) === p) || list.find((m) => plain(m.fileName).startsWith(p));
    if (hit) return hit;
  }
  return null;
}

// Mod ids that are the game, the loader or Java itself, never "a mod to turn off".
const PLATFORM_IDS = new Set(['minecraft', 'java', 'fabricloader', 'fabric-loader', 'quilt_loader', 'forge', 'neoforge', 'fml', 'mixinextras', 'mixin']);

// Class name prefixes that belong to Java, Minecraft, the loaders or common libraries: never "the mod that crashed".
const LIBRARY = /^(java|javax|jdk|sun|com\.sun|kotlin|kotlinx|scala|net\.minecraft|com\.mojang|net\.fabricmc|org\.quiltmc|net\.neoforged|net\.minecraftforge|cpw\.mods|org\.spongepowered|com\.llamalad7|org\.lwjgl|com\.google|org\.apache|org\.slf4j|io\.netty|it\.unimi|org\.objectweb|org\.joml|com\.electronwill|oshi|com\.ibm|org\.jetbrains|org\.openjdk|com\.modrinth|org\.prismlauncher|org\.multimc)\./;

/** The mod a class belongs to, from the jar package index ({ prefixes: { 'me.cortex.voxy': modKey }, mixins: { 'x.mixins.json': modKey } }). */
function modOfClass(packages, cls) {
  const map = packages?.prefixes;
  if (!map || !cls) return null;
  const parts = String(cls).replace(/\//g, '.').split('.');
  for (let n = parts.length - 1; n >= 2; n--) {
    const hit = map[parts.slice(0, n).join('.')];
    if (hit) return hit;
  }
  return null;
}

// ---- the crash zone and its exception chain --------------------------------------------------------

function gather(input) {
  const report = linesOf(input.crashReport);
  const hs = linesOf(input.hsErr);
  const log = linesOf(input.latestLog);
  const out = linesOf(input.output);
  const tail = [...log.slice(-LOG_TAIL), ...out.slice(-LOG_TAIL)];
  return {
    report, hs, log, out,
    zone: [...report, ...hs.slice(0, 400), ...tail], // where it crashed
    crashZone: report.length ? [...report, ...hs.slice(0, 400)] : [...hs.slice(0, 400), ...tail], // with a crash report: only the report
    all: [...report, ...log, ...out], // loader messages are looked for everywhere
  };
}

/** Stack frames as { cls, mod, jar } in order: NeoForge/Forge name the mod ("TRANSFORMER/sodium@0.8.13/..."), Fabric needs the index. */
function framesOf(lines, packages) {
  const out = [];
  for (const l of lines) {
    const m = /^\s*at\s+(?:([\w.-]+)\/(?:([\w.-]+)(?:@[^/\s]*)?\/)?)?(?:knot\/\/)?([\w$.]+)\.([\w$<>]+)\(/.exec(l);
    if (!m) continue;
    const cls = m[3];
    let mod = null;
    if (m[1] === 'TRANSFORMER' && m[2] && !PLATFORM_IDS.has(m[2].toLowerCase())) mod = m[2].toLowerCase();
    // Mixin handler methods carry the mod id: "handler$gbn000$voxy$handleDisconnectAsCrash" (Fabric's Mixin, real crash report).
    const h = /\$[a-z]{3}\d{3}\$([a-z][a-z0-9_]+)\$/.exec(m[4]);
    if (!mod && h && !PLATFORM_IDS.has(h[1])) mod = h[1];
    if (!mod && !LIBRARY.test(cls)) mod = modOfClass(packages, cls);
    const jar = /~?\[([^\]/]+?\.jar)(?:%23\d+)?!/.exec(l);
    out.push({ cls, mod, jar: jar ? jar[1] : null, library: LIBRARY.test(cls), line: l });
  }
  return out;
}

const EX_HEAD = /^(?:Caused by: )?((?:[a-z_$][\w$]*\.)+[A-Z][\w$]*)(?::\s?(.*))?$/;
const isHead = (l) => { const m = EX_HEAD.exec(l.trim()); return m && /(Exception|Error|Throwable)$/.test(m[1]) ? m : null; };

/**
 * An exception with its "Caused by" chain: [{ type, message, line, frames: [lines] }]. The crash report's first one (that's
 * the crash); in a log, the last one that starts a chain (earlier ones were survived).
 */
function exceptionChain(lines, { last = false } = {}) {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!isHead(lines[i]) || lines[i].trim().startsWith('Caused by')) continue;
    if (!/^\s+at\s/.test(lines[i + 1] || '') && !/^\s+at\s/.test(lines[i + 2] || '')) continue; // a chain has frames
    start = i;
    if (!last) break;
  }
  if (start < 0) return [];
  const chain = [];
  let cur = null;
  for (const l of lines.slice(start)) {
    const head = isHead(l);
    if (head && (!cur || l.trim().startsWith('Caused by'))) {
      cur = { type: head[1], message: head[2] || '', line: l.trim(), frames: [] };
      chain.push(cur);
      continue;
    }
    if (head) break; // another, unrelated exception
    if (/^\s+at\s/.test(l)) { cur.frames.push(l); continue; }
    if (/^\s+\.\.\. \d+ more|^\s+Suppressed:|^\s*(\{|\*|:\d|Mixins:)/.test(l)) continue;
    if (chain.length && cur.frames.length && !/^\s/.test(l)) break; // back to normal output
  }
  return chain;
}
const chainOf = (t) => (t.report.length ? exceptionChain(t.report) : exceptionChain(t.zone, { last: true }));

// ---- results ---------------------------------------------------------------------------------------

function modInfo(mods, ref) {
  const isFile = String(ref.id || '').startsWith('file:');
  const folded = ref.id && !isFile ? foldModId(ref.id) : null; // Fabric API's modules are Fabric API
  const m = findMod(mods, { ...ref, id: folded || ref.id });
  const id = (m?.modId || folded || '').toLowerCase() || null;
  return {
    modId: id,
    // The installed project's name, else a name the log gave or a known one: "Fabric API", never "fabric-api".
    title: m?.title || (folded ? modName(folded, { mods: [...(mods || []), ...(mods?.known || [])], logName: ref.name }) : null) || ref.name || (isFile ? String(ref.id).slice(5) : ref.id) || ref.file || 'a mod',
    installed: Boolean(m),
    file: m?.file || null,
    fileName: m?.fileName || null,
    enabled: m ? m.enabled !== false : null,
    layer: m?.layer || null,
    source: m?.source || null,
    projectId: m?.projectId || null,
    url: m?.url || null,
  };
}

const disableFix = (mod) => (mod.installed && mod.enabled !== false ? { kind: 'disable', modId: mod.modId, file: mod.file, label: `Turn off ${mod.title}` } : null);
// The page opens from the recorded project, or by looking the file up on the sites.
const pageFix = (mod) => (mod.installed ? { kind: 'page', modId: mod.modId, file: mod.file, label: `Open ${mod.title}'s page` } : null);
const installFix = (name, version) => ({ kind: 'install', query: name, version: version || null, label: `Find ${name}` });
// A needed mod that is there but switched off: turning it on is the fix, not finding it again.
const enableFix = (mod) => (mod.installed && mod.enabled === false && mod.file ? { kind: 'enable', modId: mod.modId, file: mod.file, title: mod.title, label: `Turn ${mod.title} back on` } : null);
/** The first sentence of a text ("Java 21. Then …" keeps "Java 21."): the card shows one. */
const firstSentence = (text) => String(text || '').split(/(?<=[.!?])\s+(?=[A-Z“"])/)[0] || '';

function result(r) {
  const mods = (r.mods || []).filter(Boolean);
  const fixes = [];
  const seen = new Set();
  for (const f of r.fixes || []) {
    if (!f) continue;
    const key = `${f.kind}:${f.modId || f.query || f.path || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    fixes.push(f);
  }
  return {
    cause: r.cause,
    title: r.title,
    short: r.short || r.title,
    explanation: r.explanation,
    sentence: r.sentence || null,
    modIds: [...new Set(mods.map((m) => m.modId).filter(Boolean))],
    mods,
    fixes,
    evidenceLines: [...new Set((r.evidence || []).filter(Boolean).map((l) => String(l).trim().slice(0, 300)))].slice(0, MAX_EVIDENCE),
    confidence: r.confidence,
    details: r.details || {},
  };
}

/** A list in words: "A", "A and B", "A, B and C". */
const andList = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// ---- the loader's own problem lists ---------------------------------------------------------------

/**
 * Every "this mod needs that" problem the loaders print when they refuse to start, as
 * { kind: 'missing' | 'version' | 'breaks', mod: {id,name}, dep: {id,name}, want, have, line }.
 */
function loaderProblems(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = clean(lines[i]);
    let m;
    // Fabric / Quilt (and Sinytra Connector on Forge: "mod Better End (betterend) 4.0.11 requires any 3.0.x version of bclib, which is missing!"), real: " - Mod 'Better Statistics Screen' (betterstats) 3.12.6+fabric-1.20.1 requires version 3.12.2 or later of tcdcommons, which is missing!"
    // and "requires any version of mod 'Sodium' (sodium), which is missing!" (the form crashhints.js reads)
    if ((m = /[Mm]od '?(.+?)'? \(([\w.-]+)\) \S+ requires (.+?) of (?:mod )?(?:'([^']+)' \(([^)]+)\)|([\w.-]+)), which is missing!/.exec(l))) {
      out.push({ kind: 'missing', mod: { id: m[2], name: m[1] }, dep: { id: m[5] || m[6], name: m[4] || m[6] }, want: m[3].replace(/^any version$/, ''), line: lines[i] });
      continue;
    }
    // Fabric, real: "Mod 'Nvidium' (nvidium) 0.2.6-beta requires version 0.5.7 or version 0.5.8 of mod 'Sodium' (sodium), but only the wrong version is present: 0.5.13+mc1.20.1!"
    // also "of 'Minecraft' (minecraft)" and "of 'OpenJDK 64-Bit Server VM' (java)" (both real)
    if ((m = /[Mm]od '?(.+?)'? \(([\w.-]+)\) \S+ requires (.+?) of (?:mod )?'([^']+)' \(([^)]+)\), but only the wrong version is present: ([^!]+)!/.exec(l))) {
      out.push({ kind: 'version', mod: { id: m[2], name: m[1] }, dep: { id: m[5], name: m[4] }, want: m[3], have: m[6], line: lines[i] });
      continue;
    }
    // Fabric, real: "Mod 'Sodium' (sodium) 0.9.3+mc26.3 is incompatible with version 1.12.0 or earlier of mod 'Iris' (iris), yet a conflicting version is present: 1.11.7+mc26.3!"
    if ((m = /[Mm]od '?(.+?)'? \(([\w.-]+)\) \S+ is incompatible with (.+?) of (?:mod )?'([^']+)' \(([^)]+)\), yet a conflicting version is present: ([^!]+)!/.exec(l))) {
      out.push({ kind: 'breaks', mod: { id: m[2], name: m[1] }, dep: { id: m[5], name: m[4] }, want: m[3], have: m[6], line: lines[i] });
      continue;
    }
    // NeoForge / Forge log, real: "Mod ID: 'embeddium', Requested by: 'monocle', Expected range: '[1.0.7,)', Actual version: '[MISSING]'"
    // and "Mod ID: 'sodium', Requested by: 'betterblockentities', Expected range: '[0.8.12,)', Actual version: '0.6.13+mc1.21.1'"
    if ((m = /Mod ID: '([^']+)', Requested by: '([^']+)', Expected range: '([^']*)', Actual version: '([^']*)'/.exec(l))) {
      const missing = m[4] === '[MISSING]';
      out.push({ kind: missing ? 'missing' : 'version', mod: { id: m[2] }, dep: { id: m[1] }, want: m[3], have: missing ? null : m[4], line: lines[i] });
      continue;
    }
    // NeoForge / Forge crash report, real: "Failure message: Mod disenchanting_table requires monolib 2.1.0 or above" + "Currently, monolib is not installed"
    if ((m = /Failure message: Mod (\S+) requires (\S+) (.+?)\s*$/.exec(l))) {
      const next = clean(lines[i + 1] || '');
      const missing = /is not installed/.test(next);
      const have = /Currently, \S+ is (\S+)/.exec(next); // UNVERIFIED: the "installed but too old" wording of this line
      out.push({ kind: missing ? 'missing' : 'version', mod: { id: m[1] }, dep: { id: m[2] }, want: m[3], have: missing ? null : have?.[1] || null, line: lines[i] });
      continue;
    }
    // NeoForge log, real: "Mod §eaether_ii§r requires §6neoforge§r §o26.1.2.84 or above§r" (the "Mod ID:" line above comes first)
    if ((m = /\]: Mod (\S+) requires (\S+) (.+? or above)\s*$/.exec(l))) {
      if (!out.some((p) => p.mod.id === m[1] && p.dep.id === m[2])) out.push({ kind: 'version', mod: { id: m[1] }, dep: { id: m[2] }, want: m[3], line: lines[i] });
      continue;
    }
    // NeoForge, UNVERIFIED: "Mod §ea§r is incompatible with §eb§r" (FML's incompatible-mod message)
    if ((m = /\bMod (\S+) is incompatible with (\S+)/.exec(l)) && !/yet a conflicting/.test(l)) {
      out.push({ kind: 'breaks', mod: { id: m[1] }, dep: { id: m[2] }, line: lines[i] });
    }
  }
  const seen = new Set();
  return out.filter((p) => { const k = `${p.kind}:${p.mod.id}:${p.dep.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

// The vendors' own driver download pages (opened in the browser; nothing is downloaded by Junction).
const DRIVER_PAGES = {
  NVIDIA: 'https://www.nvidia.com/en-us/drivers/',
  AMD: 'https://www.amd.com/en/support/download/drivers.html',
  Intel: 'https://www.intel.com/content/www/us/en/support/detect.html',
};
const LOADER_IDS = { fabricloader: 'Fabric Loader', 'fabric-loader': 'Fabric Loader', quilt_loader: 'Quilt Loader', neoforge: 'NeoForge', forge: 'Forge' };

// ---- the rules, checked in this order ----------------------------------------------------------------

const RULES = [
  // 1. A mod needs another mod that isn't installed.
  {
    cause: 'missing-dependency',
    test(t, input) {
      const all = loaderProblems(t.all).filter((p) => p.kind === 'missing' && !PLATFORM_IDS.has(p.dep.id.toLowerCase()));
      if (!all.length) return null;
      // One entry per mod to download: Fabric API's modules (fabric-resource-conditions-api-v1, ...) are Fabric API.
      const groups = new Map();
      for (const p of all) {
        const id = foldModId(p.dep.id);
        if (!groups.has(id)) groups.set(id, { id, dep: modInfo(input.mods, { id, name: p.dep.name }), want: p.want || null, needers: new Map() });
        const g = groups.get(id);
        const n = modInfo(input.mods, p.mod);
        g.needers.set(n.modId || n.title, n);
      }
      const list = [...groups.values()];
      const first = list[0];
      const depName = first.dep.title;
      const needers = [...new Map(list.flatMap((g) => [...g.needers.entries()])).values()];
      const firstNeeders = [...first.needers.values()];
      const off = first.dep.installed && first.dep.enabled === false;
      const others = list.slice(1).map((g) => g.dep.title);
      const want = list.length === 1 && first.want ? ` (${first.want})` : '';
      const count = (n) => (n === 1 ? `${needers[0].title} needs` : `${n} of your mods need`);
      return {
        title: firstNeeders.length === 1 ? `${firstNeeders[0].title} needs ${depName}, which ${off ? 'is turned off' : "isn't installed"}` : `${firstNeeders.length} mods need ${depName}, which ${off ? 'is turned off' : "isn't installed"}`,
        short: `${depName} is ${off ? 'turned off' : 'missing'}`,
        sentence: `${count(needers.length)} ${andList(list.map((g) => g.dep.title))} to start.`,
        explanation: `${andList(firstNeeders.map((m) => m.title))} can't start without ${depName}${want}. ${off ? `Turn ${depName} back on` : `Install ${depName} for this Minecraft version and loader`}, then press Play again.${others.length ? ` Also missing: ${andList(others.slice(0, 4))}.` : ''}`,
        mods: needers,
        fixes: list.slice(0, 3).map((g) => enableFix(g.dep) || installFix(g.dep.title, list.length === 1 ? g.want : null)),
        evidence: all.map((p) => p.line),
        confidence: 'high',
        details: { missing: list.flatMap((g) => [...g.needers.values()].map((n) => ({ modId: g.id, name: g.dep.title, version: g.want, requestedBy: n.modId }))) },
      };
    },
  },
  // 2. A mod made for another Minecraft version or another loader version.
  {
    cause: 'wrong-game-version',
    test(t, input) {
      const all = loaderProblems(t.all).filter((p) => p.kind === 'version' && ['minecraft', ...Object.keys(LOADER_IDS)].includes(p.dep.id.toLowerCase()));
      if (!all.length) return null;
      const mc = all.filter((p) => p.dep.id.toLowerCase() === 'minecraft');
      const pick = mc[0] || all[0];
      const mod = modInfo(input.mods, pick.mod);
      const mods = all.map((p) => modInfo(input.mods, p.mod));
      if (mc.length) {
        return {
          title: `${mod.title} was made for a different Minecraft version`,
          short: `${mod.title} is for another Minecraft version`,
          explanation: `${mod.title} wants Minecraft ${pick.want}${pick.have ? `, but this instance runs ${pick.have}` : ''}. Turn it off, or update it to a version made for this Minecraft, then press Play again.`,
          mods, fixes: [disableFix(mod), pageFix(mod), ...mods.slice(1, 3).map(disableFix)], evidence: all.map((p) => p.line), confidence: 'high',
        };
      }
      const loaderName = LOADER_IDS[pick.dep.id.toLowerCase()] || pick.dep.id;
      return {
        title: `${mod.title} needs a newer ${loaderName}`,
        short: `${mod.title} needs a newer ${loaderName}`,
        explanation: `${mod.title} wants ${loaderName} ${pick.want}${pick.have ? `, but this instance has ${pick.have}` : ''}. Pick a newer loader version in this instance's Settings tab (or use an older version of the mod), then press Play again.`,
        mods, fixes: [{ kind: 'settings', label: 'Open settings' }, pageFix(mod), disableFix(mod)], evidence: all.map((p) => p.line), confidence: 'high',
        details: { loader: pick.dep.id, want: pick.want, have: pick.have || null },
      };
    },
  },
  // 3. Wrong Java version.
  {
    cause: 'java-version',
    test(t, input) {
      // Fabric, real: "requires version 25 or later of 'OpenJDK 64-Bit Server VM' (java), but only the wrong version is present: 21!"
      const fab = loaderProblems(t.all).find((p) => p.kind === 'version' && p.dep.id.toLowerCase() === 'java');
      if (fab) {
        const need = /(\d+)/.exec(fab.want)?.[1];
        const mod = modInfo(input.mods, fab.mod);
        return {
          title: `${mod.title} needs Java ${need || 'a newer version'}`,
          short: `Needs Java ${need || 'a newer version'}`,
          explanation: `${mod.title} needs Java ${fab.want}, but the game ran on Java ${fab.have}. In this instance's Settings tab, clear the Java path to use the automatic Java (or pick Java ${need || 'a newer one'}), then press Play again.`,
          mods: [mod], fixes: [{ kind: 'java', version: need ? Number(need) : null, label: 'Change Java' }, disableFix(mod)], evidence: [fab.line], confidence: 'high',
          details: { needJava: need ? Number(need) : null, hadJava: Number(fab.have) || null },
        };
      }
      // UNVERIFIED: "java.lang.UnsupportedClassVersionError: x/Y has been compiled by a more recent version of the Java Runtime
      // (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 61.0"
      for (const l of t.zone.length ? [...t.zone, ...t.out] : t.out) {
        const m = /UnsupportedClassVersionError:?\s*(\S+)?.*?class file version (\d+(?:\.\d+)?).*?up to (\d+(?:\.\d+)?)/.exec(l);
        if (!m) continue;
        const need = javaForClassVersion(m[2]);
        const had = javaForClassVersion(m[3]);
        const cls = m[1] ? m[1].replace(/\//g, '.') : null;
        const owner = cls ? modOfClass(input.packages, cls) : null;
        const mod = owner ? modInfo(input.mods, { id: owner }) : null;
        return {
          title: `${mod?.title || 'Part of the game'} needs Java ${need}`,
          short: `Needs Java ${need}`,
          explanation: `${mod ? mod.title : 'Something in this instance'} was built for Java ${need}, but the game ran on Java ${had}. In this instance's Settings tab, clear the Java path to use the automatic Java (or pick Java ${need} or newer), then press Play again.`,
          mods: mod ? [mod] : [], fixes: [{ kind: 'java', version: need, label: 'Change Java' }], evidence: [l], confidence: 'high',
          details: { needJava: need, hadJava: had },
        };
      }
      return null;
    },
  },
  // 4. Mods that don't work together (the loader or a mod says so), and a dependency in the wrong version.
  {
    cause: 'incompatible-mods',
    test(t, input) {
      const probs = loaderProblems(t.all);
      const breaks = probs.filter((p) => p.kind === 'breaks');
      const versions = probs.filter((p) => p.kind === 'version' && !PLATFORM_IDS.has(p.dep.id.toLowerCase()) && !LOADER_IDS[p.dep.id.toLowerCase()]);
      if (breaks.length) {
        const p = breaks[0];
        const a = modInfo(input.mods, p.mod);
        const b = modInfo(input.mods, p.dep);
        return {
          title: `${a.title} doesn't work with this version of ${b.title}`,
          short: `${a.title} and ${b.title} clash`,
          explanation: `${a.title} refuses to run with ${b.title}${p.have ? ` ${p.have}` : ''}${p.want ? ` (it is incompatible with ${p.want})` : ''}. Update one of them to a version that fits the other, or turn one off, then press Play again.`,
          mods: [a, b], fixes: [pageFix(b), pageFix(a), disableFix(b), disableFix(a)], evidence: breaks.map((x) => x.line), confidence: 'high',
        };
      }
      if (versions.length) {
        const p = versions[0];
        const a = modInfo(input.mods, p.mod);
        const b = modInfo(input.mods, p.dep);
        const more = versions.length > 1 ? ` ${versions.length - 1} more mod${versions.length > 2 ? 's have' : ' has'} the same kind of problem.` : '';
        return {
          title: `${a.title} needs a different version of ${b.title}`,
          short: `${a.title} needs another ${b.title}`,
          explanation: `${a.title} needs ${b.title} ${p.want}${p.have ? `, but ${p.have} is installed` : ''}. Update ${b.title} (or ${a.title}) so they fit, then press Play again.${more}`,
          mods: [a, b, ...versions.slice(1, 3).map((x) => modInfo(input.mods, x.mod))],
          fixes: [pageFix(b), pageFix(a), b.installed ? null : installFix(b.title, p.want), disableFix(a)], evidence: versions.map((x) => x.line), confidence: 'high',
        };
      }
      for (let i = 0; i < t.all.length; i++) {
        const l = t.all[i];
        // KubeJS Tweaks (All the Mods packs), real: "Incompatible mod loaded: letmedespawn" + " - Reason: ..."
        let m = /Incompatible mod loaded:\s*([a-z0-9_.-]+)/i.exec(l);
        if (m) {
          const mod = modInfo(input.mods, { id: m[1] });
          const reason = /^\s*-?\s*Reason:\s*(.+?)\s*$/.exec(t.all[i + 1] || '')?.[1];
          return {
            title: `${mod.title} doesn't work with this modpack`,
            short: `${mod.title} doesn't fit this modpack`,
            explanation: `The modpack stopped the game on purpose because ${mod.title} is installed${reason ? `: "${reason.replace(/\.$/, '')}"` : ''}. Turn it off, then press Play again.`,
            mods: [mod], fixes: [disableFix(mod)], evidence: [l, t.all[i + 1]], confidence: 'high',
          };
        }
        // Sodium's options, real: "Multiple overrides for option 'sodium:general.fullscreen'! Sources: borderlesswindow and chloride"
        m = /Multiple overrides for option '([^']+)'! Sources: ([a-z0-9_.-]+) and ([a-z0-9_.-]+)/i.exec(l);
        if (m && t.zone.includes(l)) {
          const a = modInfo(input.mods, { id: m[2] });
          const b = modInfo(input.mods, { id: m[3] });
          return {
            title: `${a.title} and ${b.title} change the same setting`,
            short: `${a.title} and ${b.title} clash`,
            explanation: `Both ${a.title} and ${b.title} try to take over the same video setting, and Sodium allows only one. Turn one of them off, then press Play again.`,
            mods: [a, b], fixes: [disableFix(a), disableFix(b)], evidence: [l], confidence: 'high',
          };
        }
      }
      return null;
    },
  },
  // 5. The same mod twice.
  {
    cause: 'duplicate-mods',
    test(t, input) {
      for (let i = 0; i < t.all.length; i++) {
        const l = clean(t.all[i]);
        // UNVERIFIED (NeoForge / Forge): "Found duplicate mods:" then "Mod ID: 'x' from mod files: a.jar, b.jar"
        // UNVERIFIED (Fabric): "Mod 'X' (x) ... is duplicated" / "Found 2 duplicate mods"
        const m = /Mod ID: '([^']+)' from mod files: (.+)$/.exec(l) || /Duplicate mods? found.*?\b([a-z0-9_.-]+)\b/i.exec(l) || /Mod '[^']+' \(([^)]+)\).*\bduplicat/i.exec(l);
        if (m && /duplicat|from mod files/i.test(l + (t.all[i - 1] || ''))) {
          const files = m[2] ? m[2].split(/,\s*/) : [];
          const copies = (input.mods || []).filter((x) => String(x.modId || '').toLowerCase() === m[1].toLowerCase() && x.enabled !== false);
          const mods = copies.length ? copies.map((c) => modInfo(input.mods, { file: c.fileName })) : files.map((f) => modInfo(input.mods, { file: f.trim(), id: m[1] }));
          return dupResult(mods.length ? mods : [modInfo(input.mods, { id: m[1] })], [l], 'high');
        }
      }
      // The mod list alone is not enough: real crashes in packs with two jars sharing a mod id (Origins, CC: Tweaked addons)
      // had nothing to do with it, and the loaders refuse real duplicates with the message above. (The Content tab flags them.)
      return null;
    },
  },
  // 6. Out of memory.
  {
    cause: 'out-of-memory',
    test(t) {
      // Real: "java.lang.OutOfMemoryError: Java heap space". UNVERIFIED: "GC overhead limit exceeded".
      // Not "Out of stack space": that one is LWJGL's own small stack (real, Vulkan renderer), more memory doesn't help.
      const hit = [...t.zone, ...t.out].find((l) => /OutOfMemoryError: (Java heap space|GC overhead limit exceeded)/.test(l));
      if (hit) {
        return {
          title: 'Minecraft ran out of memory',
          short: 'Out of memory',
          explanation: 'The game used up all the memory it was given. Give this instance more memory in its Settings tab (or use fewer or lighter mods), then press Play again.',
          fixes: [{ kind: 'memory', label: 'Raise memory' }], evidence: [hit], confidence: 'high',
        };
      }
      // UNVERIFIED: hs_err "There is insufficient memory for the Java Runtime Environment to continue." (the PC itself ran out)
      const native = t.hs.find((l) => /insufficient memory for the Java Runtime|Native memory allocation \(\w+\) failed/.test(l));
      if (native) {
        return {
          title: 'Your PC ran out of memory',
          short: 'The PC ran out of memory',
          explanation: 'Windows could not give the game the memory it asked for. Close other programs while playing, or give this instance a little less memory in its Settings tab, then press Play again.',
          fixes: [{ kind: 'memory', label: 'Change memory' }], evidence: [native], confidence: 'high',
        };
      }
      return null;
    },
  },
  // 7. The graphics driver crashed.
  {
    cause: 'graphics-driver',
    test(t) {
      // hs_err, real: "# C  [nvoglv64.dll+0xe5cf89]" (NVIDIA). UNVERIFIED: atio6axx.dll / atioglxx.dll / amdvlk64.dll (AMD), ig*icd64.dll (Intel).
      const frame = t.hs.find((l) => /^#\s+C\s+\[(nvoglv(64|32)|nvwgf2umx|atio6axx|atioglxx|amdvlk64|amdxc64|ig\w*icd(64|32)|ig\d+\w*)\.dll/i.test(l));
      const vendor = (s) => (/nv/i.test(s) ? 'NVIDIA' : /ati|amd/i.test(s) ? 'AMD' : /ig/i.test(s) ? 'Intel' : '');
      // Real (Minecraft's Vulkan renderer, crash reports): "GpuDeviceLossException: VK_ERROR_DEVICE_LOST", "Failed to create image: VK_ERROR_INITIALIZATION_FAILED".
      // UNVERIFIED: "Pixel format not accelerated", "GLFW error 65542", "WGL: The driver does not appear to support OpenGL".
      const msg = frame ? null : t.zone.find((l) => /VK_ERROR_DEVICE_LOST|GpuDeviceLossException|VK_ERROR_INITIALIZATION_FAILED|Pixel format not accelerated|GLFW error[: ]*65542|GLFW error[: ]*65543|WGL: The driver does not appear to support OpenGL|Failed to create (?:the )?(?:GLFW|OpenGL) (?:window|context)/i.test(l));
      if (!frame && !msg) return null;
      const v = frame ? vendor(/\[(\w+)\.dll/.exec(frame)[1]) : '';
      return {
        title: 'The graphics driver crashed',
        short: 'Graphics driver crash',
        explanation: `The crash happened inside the ${v ? `${v} ` : ''}graphics driver, not in Minecraft itself. Update your graphics driver${v ? ` from ${v}'s website` : ''} and press Play again. If it keeps happening, try turning off shader or rendering mods.`,
        fixes: [{ kind: 'driver', vendor: v || null, url: DRIVER_PAGES[v] || null, label: v ? `Get the latest ${v} driver` : 'Update the graphics driver' }],
        evidence: [frame || msg], confidence: frame ? 'high' : 'medium',
        details: { vendor: v || null },
      };
    },
  },
  // 8. A mixin (a mod's change to the game's code) couldn't be applied.
  {
    cause: 'mixin-failed',
    test(t, input) {
      // A FATAL mixin line in a log can be harmless (real: a 35-minute session after one), so with a crash report only the report counts.
      const zone = t.crashZone;
      for (const l of zone) {
        // Real: "MixinApplyError: Mixin [rrls.mixins.json:workaround.textures.AbstractTextureMixin from mod rrls] from phase [DEFAULT] in config [rrls.mixins.json] FAILED during PREPARE"
        // Real: "Mixin prepare for mod rrls failed preparing ... in rrls.mixins.json" / "Mixin apply for mod wover failed wover.block.mixins.common.json:..."
        // Real: "InjectionError: Critical injection failure: Callback method voxy$injectRender(...) in client.voxy.mixins.json:sodium.MixinDefaultChunkRenderer from mod voxy failed injection check"
        // Real: "Critical injection failure: @Inject annotation on getLeftText could not find any targets ... [handler$jah002$necronomicon$getLeftText(...)"
        // UNVERIFIED (older Mixin, no "from mod"): "Mixin [foo.mixins.json:BarMixin] from phase [DEFAULT] in config [foo.mixins.json] FAILED during APPLY"
        let id = null;
        let config = null;
        let m;
        if ((m = /Mixin \[([\w.-]+\.json):([\w.$]+)(?: from mod ([\w.-]+))?\][^\n]*FAILED/.exec(l))) { config = m[1]; id = m[3]; }
        else if ((m = /Mixin (?:apply|prepare) for mod ([\w.-]+) failed.*?([\w.-]+\.json)/.exec(l))) { id = m[1]; config = m[2]; }
        else if ((m = /(?:Critical injection failure|InvalidMixinException|InvalidInjectionException|InjectionError).*?([\w.-]+\.json):([\w.$]+) from mod ([\w.-]+)/.exec(l))) { config = m[1]; id = m[3]; }
        else if ((m = /Critical injection failure.*?handler\$[a-z]{3}\d{3}\$([a-z][a-z0-9_]*)\$/.exec(l))) id = m[1];
        if (!m) continue;
        if (!id && config) id = input.packages?.mixins?.[config] || null;
        config = config || '';
        const mod = modInfo(input.mods, id ? { id } : { name: config.replace(/\.mixins?.*$/, '').replace(/[._-](client|common|fabric|forge|neoforge)$/, '') });
        const notFound = zone.find((x) => /@Mixin target \S+ was not found|could not find any targets matching/.test(x));
        return {
          title: `${mod.title} couldn't change the game's code`,
          short: `${mod.title} failed to load`,
          explanation: `${mod.title} tried to change part of Minecraft${notFound ? " that isn't there" : ''} and the game stopped. ${notFound ? 'That usually means this version of the mod was made for a different Minecraft version or clashes with another mod. ' : 'It may clash with another mod or be the wrong version. '}Turn it off or update it, then press Play again.`,
          mods: [mod], fixes: [disableFix(mod), pageFix(mod)], evidence: [l, notFound], confidence: mod.installed || id ? 'high' : 'medium',
          details: { mixinConfig: config },
        };
      }
      return null;
    },
  },
  // 9. A mod crashed while starting.
  {
    cause: 'mod-crashed',
    test(t, input) {
      for (let i = 0; i < t.crashZone.length; i++) {
        const l = t.crashZone[i];
        // Fabric, real: "Could not execute entrypoint stage 'preLaunch' due to errors, provided by 'sodium' at '...'!"
        let m = /Could not execute entrypoint stage '(\w+)' due to errors, provided by '([\w.-]+)'/.exec(l);
        // Forge (crash report), real: "Failure message: Simple RPC (simplerpc) has failed to load correctly"
        // NeoForge crash report, real: "-- Mod loading issue for: monocle --" (used only when it is not a "requires" problem, which rule 1 reads)
        if (!m) { const f = /(?:Failure message: )?(.+?) \(([\w.-]+)\) has failed to load correctly/.exec(l); if (f) m = [f[0], 'load', f[2], f[1].replace(/^.*Failure message:\s*/, '').trim()]; }
        if (!m) { const f = /^-- Mod loading issue for: ([\w.-]+) --/.exec(l); if (f && !/requires/.test(t.crashZone.slice(i, i + 5).join(' '))) m = [f[0], 'load', f[1]]; }
        if (!m) continue;
        const mod = modInfo(input.mods, { id: m[2], name: m[3] });
        const near = t.crashZone.slice(i, i + 8);
        const why = near.find((x) => /Exception message: (?!<No)|java\.lang\.\w+(Error|Exception)/.test(x) && x !== l);
        return {
          title: `${mod.title} crashed while the game was starting`,
          short: `${mod.title} crashed`,
          explanation: `${mod.title} hit an error while loading, so Minecraft stopped. Update it or turn it off, then press Play again. If it only started after adding another mod, that mod may be the real cause.`,
          mods: [mod], fixes: [disableFix(mod), pageFix(mod)], evidence: [l, why], confidence: mod.installed ? 'high' : 'medium',
        };
      }
      return null;
    },
  },
  // 10. A config file the game can't read.
  {
    cause: 'broken-config',
    test(t, input) {
      // UNVERIFIED (no real crash of this kind on file): NightConfig "ParsingException" for .toml, Gson "JsonSyntaxException" /
      // "MalformedJsonException" for .json, both with a config/ path near them. (Real logs show these parse errors many times
      // without a crash, so only the crash zone counts.)
      const zone = t.crashZone;
      for (let i = 0; i < zone.length; i++) {
        if (!/ParsingException|JsonSyntaxException|MalformedJsonException|JsonParseException|Failed (?:to )?(?:load|loading|read|parse) config|Not a valid TOML|Invalid (?:TOML|JSON)/i.test(zone[i])) continue;
        const near = zone.slice(Math.max(0, i - 3), i + 4).join('\n');
        const pm = /((?:^|[\s'"(\[\\/])(?:config|defaultconfigs|serverconfig)[\\/][^\s'"()\]]+?\.(?:toml|json5?|cfg|properties|ya?ml|txt|snbt))/i.exec(near);
        const forge = /Failed loading config file ([\w.-]+\.toml) of type \w+ for modid/.exec(near); // UNVERIFIED: Forge names only the file (it lives in config/)
        if (!pm && !forge) continue;
        const rel = pm ? pm[1].replace(/^[\s'"(\[\\/]+/, '').replace(/\\/g, '/') : `config/${forge[1]}`;
        const ownerId = /for modid ([\w.-]+)/.exec(near)?.[1] || null; // Forge: "Failed loading config file x.toml of type CLIENT for modid y"
        const mod = ownerId ? modInfo(input.mods, { id: ownerId }) : null;
        return {
          title: `A config file is broken: ${rel}`,
          short: 'A config file is broken',
          explanation: `Minecraft couldn't read ${rel}${mod ? ` (from ${mod.title})` : ''}. Open it and fix the mistake, or delete the file so the mod writes a fresh one, then press Play again.`,
          mods: mod ? [mod] : [], fixes: [{ kind: 'config', path: rel, label: 'Open config file' }], evidence: [zone[i]], confidence: 'high',
          details: { configFile: rel },
        };
      }
      return null;
    },
  },
  // 11. A mod file that's damaged or only half downloaded.
  {
    cause: 'corrupt-jar',
    test(t, input) {
      // The zip errors are real ("java.util.zip.ZipException: zip END header not found", seen for a resource pack zip);
      // the same error naming a mod jar is UNVERIFIED.
      const zone = t.crashZone;
      for (let i = 0; i < zone.length; i++) {
        if (!/ZipException|zip END header not found|invalid LOC header|invalid CEN header|error in opening zip file|zip file is empty|Invalid or corrupt jarfile|ZipError|not a zip file|broken zip/i.test(zone[i])) continue;
        const near = zone.slice(Math.max(0, i - 2), i + 3).join('\n');
        const jm = /([^\\/\s'"\[]+\.jar)\b/.exec(near);
        if (!jm) continue;
        const mod = modInfo(input.mods, { file: jm[1] });
        if (!mod.installed && !/[\\/]mods[\\/]/.test(near)) continue;
        return {
          title: `${mod.installed ? mod.title : jm[1]} is damaged`,
          short: `${mod.installed ? mod.title : jm[1]} is damaged`,
          explanation: `The file ${jm[1]} can't be opened: it's damaged or wasn't fully downloaded. Remove it and install it again (or turn it off), then press Play again.`,
          mods: [mod], fixes: [disableFix(mod), pageFix(mod)], evidence: [zone[i], jm[0] !== zone[i] ? near.split('\n').find((x) => x.includes(jm[1])) : null], confidence: 'high',
          details: { file: jm[1] },
        };
      }
      return null;
    },
  },
  // 12. A mod calls into another mod (or the game) and finds something missing: they don't fit each other.
  {
    cause: 'mod-mismatch',
    test(t, input) {
      const chain = chainOf(t);
      const ex = chain.find((c) => /NoSuchMethodError|NoSuchFieldError|AbstractMethodError|IncompatibleClassChangeError|NoClassDefFoundError|ClassNotFoundException/.test(c.type));
      if (!ex) return null;
      // Real: "NoSuchMethodError: 'void net.p3pp3rf1y.sophisticatedbackpacks.util.PlayerInventoryProvider.runOnBackpacks(...)'"
      // Real: "AbstractMethodError: Receiver class mezz.jei.library.recipes.RecipeTransferManager does not define ..."
      const ownerCls = (/'[\w.$<>\[\]]+ ([\w.$]+)\.[\w$<>]+\(/.exec(ex.message) || /'([\w.$]+)\.[\w$]+'/.exec(ex.message) || /Receiver class ([\w.$]+)/.exec(ex.message) || /^([\w/$.]+)$/.exec(ex.message.trim()) || [])[1];
      const frames = framesOf(ex.frames, input.packages);
      const callerId = frames.find((f) => f.mod)?.mod;
      if (!callerId) return null;
      const caller = modInfo(input.mods, { id: callerId });
      const owner = ownerCls ? ownerCls.replace(/\//g, '.') : null;
      const gameCls = owner && /^(net\.minecraft|com\.mojang)\./.test(owner);
      const ownerId = owner && !gameCls ? modOfClass(input.packages, owner) : null;
      const target = ownerId && ownerId !== callerId ? modInfo(input.mods, { id: ownerId }) : null;
      if (gameCls) { // UNVERIFIED: no real crash on file names a Minecraft class here
        return {
          title: `${caller.title} doesn't fit this Minecraft version`,
          short: `${caller.title} is for another Minecraft version`,
          explanation: `${caller.title} uses a part of Minecraft that isn't there in this version, so it was probably made for a different Minecraft version. Update it or turn it off, then press Play again.`,
          mods: [caller], fixes: [disableFix(caller), pageFix(caller)], evidence: [ex.line, frames[0]?.line], confidence: 'medium',
        };
      }
      if (target) {
        return {
          title: `${caller.title} doesn't fit the installed ${target.title}`,
          short: `${caller.title} and ${target.title} don't fit`,
          explanation: `${caller.title} expects a different version of ${target.title}: something it uses isn't there. Update both to versions made for each other (or turn ${caller.title} off), then press Play again.`,
          mods: [caller, target], fixes: [pageFix(caller), pageFix(target), disableFix(caller)], evidence: [ex.line, frames.find((f) => f.mod)?.line], confidence: 'medium',
        };
      }
      return {
        title: `${caller.title} is missing something it needs`,
        short: `${caller.title} is missing something`,
        explanation: `${caller.title} uses something from another mod that isn't there or is the wrong version. Update ${caller.title} and the mods it needs (its page lists them), or turn it off, then press Play again.`,
        mods: [caller], fixes: [pageFix(caller), disableFix(caller)], evidence: [ex.line, frames.find((f) => f.mod)?.line], confidence: 'medium',
      };
    },
  },
  // 13. The crash report's own guess ("Suspected Mods").
  {
    cause: 'suspected-mod',
    test(t, input) {
      const found = suspectedRefs(t);
      const mods = found.map((f) => modInfo(input.mods, f));
      if (!mods.length) return null;
      const desc = (t.report.find((l) => /^Description:/.test(l)) || '').replace(/^Description:\s*/, '');
      const first = exceptionChain(t.report)[0];
      return {
        title: `${mods[0].title} probably caused the crash`,
        short: `${mods[0].title} probably crashed`,
        explanation: `The crash report points at ${andList(mods.map((m) => m.title))}${desc ? ` (while "${desc}")` : ''}. Update ${mods.length > 1 ? 'them' : 'it'} or turn ${mods.length > 1 ? 'them' : 'it'} off, then press Play again.`,
        mods, fixes: [...mods.slice(0, 2).map(disableFix), ...mods.slice(0, 2).map(pageFix)], evidence: [first?.line, ...found.map((f) => f.line)], confidence: 'medium',
      };
    },
  },
  // 14. The mods named in the stack trace.
  {
    cause: 'stack-trace',
    test(t, input) {
      const { ordered, hits } = stackRefs(t, input);
      if (!hits.length) return null;
      const id = hits[0].mod;
      const mod = modInfo(input.mods, { id, file: hits[0].jar });
      const rootFrames = framesOf(ordered[0].frames.slice(0, 3), input.packages);
      const top = rootFrames.find((f) => !f.library);
      const confident = top && top.mod === id;
      return {
        title: `${mod.title} was running when the game crashed`,
        short: `${mod.title} may have crashed`,
        explanation: `The error came from inside ${mod.title}${confident ? '' : ' (or close to it)'}. Update it or turn it off, then press Play again. If the crash stays, the cause is somewhere else.`,
        mods: [mod], fixes: [disableFix(mod), pageFix(mod)], evidence: [ordered[0].line, hits[0].line], confidence: confident ? 'medium' : 'low',
      };
    },
  },
];

/** The crash report's "Suspected Mods" list: [{ name, id, line }], without the game and the loader. */
function suspectedRefs(t) {
  // Real: "Suspected Mods: \n\tMoonlight Library (moonlight), Version: 1.20-2.16.32" (also "Suspected Mod:"; "Suspected Mods: NONE" is skipped)
  const at = t.report.findIndex((l) => /^Suspected Mods?:/.test(l));
  if (at < 0 || /NONE|Unknown/i.test(t.report[at])) return [];
  const found = [];
  for (const l of t.report.slice(at + 1, at + 20)) {
    const m = /^\t(.+?) \(([\w.-]+)\), Version: (\S+)/.exec(l);
    if (m) found.push({ name: m[1], id: m[2], line: l });
    else if (/^\S/.test(l) || !l.trim()) { if (found.length) break; }
  }
  return found.filter((f) => !PLATFORM_IDS.has(f.id.toLowerCase()));
}

/** The exception chain (root cause first) and the stack frames in it that belong to a mod, closest to the error first. */
function stackRefs(t, input) {
  const chain = chainOf(t);
  // The deepest "Caused by" is the root; its frames (then the others) closest to the error count most.
  const ordered = [...chain].reverse();
  const hits = [];
  for (const c of ordered) for (const f of framesOf(c.frames.slice(0, 25), input.packages)) if (f.mod) hits.push({ ...f, ex: c });
  return { ordered, hits };
}

function dupResult(mods, evidence, confidence) {
  const title = mods[0]?.title || 'A mod';
  return {
    title: `${title} is installed twice`,
    short: `${title} is installed twice`,
    explanation: `There are ${mods.length > 1 ? mods.length : 'two'} copies of ${title} in the mods folder, and the game can only load one. Turn off the copy you don't want, then press Play again.`,
    mods, fixes: mods.slice(1).map(disableFix).concat(mods.length < 2 ? [disableFix(mods[0])] : []), evidence, confidence,
  };
}

// "[main/WARN]: Error loading class: a/b/C (java.lang.ClassNotFoundException: a/b/C)": a mixin for a mod that isn't installed.
// Nearly every modded log has them, and the game carries on. NeoForge puts "[mixin/]" before the colon.
const HARMLESS_WARN = /\/WARN\](?:\s*\[[^\]]*\])?:\s*Error loading class: .*ClassNotFoundException/;

/** The 5-10 lines most worth reading when no rule fits. */
function relevantLines(t) {
  const picks = [];
  const report = t.report;
  const desc = report.find((l) => /^Description:/.test(l));
  if (desc) picks.push(desc);
  const chain = chainOf(t);
  for (const c of chain) { picks.push(c.line); picks.push(...c.frames.slice(0, c === chain[0] ? 3 : 1)); }
  const pf = t.hs.findIndex((l) => /Problematic frame/.test(l));
  if (pf >= 0) picks.push(t.hs[pf + 1]);
  if (t.hs[3] && /EXCEPTION_|SIG/.test(t.hs[3])) picks.push(t.hs[3]);
  for (const l of t.zone) {
    if (picks.length >= MAX_EVIDENCE) break;
    if (HARMLESS_WARN.test(l)) continue;
    if (/\/(ERROR|FATAL)\]|^\S*(Exception|Error)\b|Exception:|Error:/.test(l) && !picks.includes(l)) picks.push(l);
  }
  return picks.filter(Boolean).slice(0, MAX_EVIDENCE);
}

// ---- suspects and the verdict ----------------------------------------------------------------------
// The card always opens with one line: "Cause: <mod or problem>" (sure) or "Most likely cause: <mod>" plus up to two
// other suspects. Suspects are ranked: the mod a rule names > a mod the crash names that also changed since the last good
// launch > other changed mods > mods in the stack trace > the crash report's "Suspected Mods".

const FALLBACK = new Set(['suspected-mod', 'stack-trace', 'unknown']);
const TIERS = ['rule', 'changed-named', 'changed', 'trace', 'suspected'];
const CHANGE_VERB = { updated: 'updated', added: 'added', enabled: 'turned on', removed: 'removed', disabled: 'turned off' };

/** One sentence for a change since the last good launch: "This started after you updated Sodium 0.6.1 → 0.6.3." */
function changeSentence(c) {
  if (!c || !CHANGE_VERB[c.kind]) return '';
  const v = (x) => (x ? ` ${x}` : '');
  if (c.kind === 'updated') return `This started after you updated ${c.title}${c.from && c.to && c.from !== c.to ? ` ${c.from} → ${c.to}` : ''}.`;
  if (c.kind === 'added') return `This started after you added ${c.title}${v(c.to)}.`;
  if (c.kind === 'removed') return `This started after you removed ${c.title}${v(c.from)}.`;
  return `This started after you ${CHANGE_VERB[c.kind]} ${c.title}.`;
}

const isLocked = (m) => m?.layer === 'pack' || m?.layer === 'pack2';
const changeMatches = (c, m) => Boolean((c.modId && m.modId && c.modId === String(m.modId).toLowerCase())
  || (m.file && (c.now?.file === m.file || c.prev?.file === m.file))
  || (m.fileName && (c.now?.fileName === m.fileName || c.prev?.fileName === m.fileName)));

/** The buttons for one suspect: go back / put back / turn back on, then "Disable it and try again". */
function suspectFixes(s) {
  const out = [];
  const c = s.change;
  if (c?.kind === 'updated' && !isLocked(s) && c.prev && (c.prev.sha1 || (c.prev.versionId && c.prev.source !== 'local'))) {
    out.push({ kind: 'rollback', file: s.file, title: s.title, prev: c.prev, from: c.to, to: c.from, label: `Go back to ${c.from || 'the version that worked'}` });
  }
  if (c?.kind === 'removed' && c.prev?.projectId && c.prev.source !== 'local') out.push({ kind: 'restore', title: s.title, prev: c.prev, label: `Put ${s.title} back` });
  if (c?.kind === 'disabled' && s.file) out.push({ kind: 'enable', file: s.file, title: s.title, label: `Turn ${s.title} back on` });
  if (s.installed && s.enabled !== false && s.file) out.push({ kind: 'retry-off', modId: s.modId, file: s.file, title: s.title, locked: isLocked(s), label: 'Disable it and try again' });
  return out;
}

/** The ranked suspects: [{ ...modInfo, tier, why, change }]. changes: modchanges.diffMods output (null: no good launch). */
function rankSuspects(r, t, input) {
  const changes = Array.isArray(input.changes) ? input.changes : [];
  const byKey = new Map();
  const keyOf = (m) => (m.modId ? `id:${m.modId}` : m.file ? `file:${m.file}` : `t:${plain(m.title)}`);
  const add = (m, tier) => {
    if (!m || (m.modId && PLATFORM_IDS.has(m.modId))) return;
    const k = keyOf(m);
    if (byKey.has(k)) return;
    let change = changes.find((c) => changeMatches(c, m)) || null;
    // ruleNamed: the rule itself is about this mod (also a missing one).
    const isOf = (list) => list.some((x) => keyOf(x) === k || (change && changeMatches(change, x)));
    const ruleNamed = isOf([...ruleMods, ...missing]);
    // isCause: this change is the cause the rule found, not just a mod that changed. A missing mod that was turned off or
    // removed is; so is a mod added that needs it. An update of a mod that needs it isn't: the update didn't remove anything.
    let isCause = false;
    if (change && definite) {
      if (r.cause === 'missing-dependency') isCause = (isOf(missing) && ['disabled', 'removed'].includes(change.kind)) || (isOf(ruleMods) && ['added', 'enabled'].includes(change.kind));
      else isCause = ruleNamed && !['disabled', 'removed'].includes(change.kind);
      // A definite cause doesn't need changed mods as suspects: one that isn't the cause keeps no "changed since" and no Go back.
      if (!isCause) change = null;
    }
    if (definite && !change && (tier === 'changed' || tier === 'changed-named')) return;
    byKey.set(k, { ...m, tier, change, ruleNamed, isCause });
  };
  const definite = !FALLBACK.has(r.cause);
  const ruleMods = FALLBACK.has(r.cause) ? [] : r.mods;
  const missing = (r.details?.missing || []).map((x) => modInfo(input.mods, { id: x.modId, name: x.name }));
  const { hits } = stackRefs(t, input);
  const traceMods = hits.map((h) => modInfo(input.mods, { id: h.mod, file: h.jar }));
  if (r.cause === 'stack-trace') traceMods.unshift(...r.mods);
  const suspMods = suspectedRefs(t).map((f) => modInfo(input.mods, f));
  const named = [...ruleMods, ...missing, ...traceMods, ...suspMods];
  for (const m of ruleMods) add(m, 'rule');
  for (const c of changes) {
    const m = named.find((x) => changeMatches(c, x));
    if (m) add({ ...m, title: m.installed ? m.title : c.title }, 'changed-named');
  }
  for (const c of changes) {
    const now = c.now || c.prev;
    add(modInfo(input.mods, { id: c.modId, file: now?.fileName, name: c.title }), 'changed');
  }
  for (const m of traceMods) add(m, 'trace');
  for (const m of suspMods) add(m, 'suspected');
  const why = (s) => {
    const verb = s.change ? CHANGE_VERB[s.change.kind] : null;
    if (s.tier === 'rule') return verb ? `named by the error, and ${verb} since the last good launch` : 'named by the error';
    if (s.tier === 'changed-named') return `${verb} since the last good launch, and the crash mentions it`;
    if (s.tier === 'changed') return `${verb} since the last good launch`;
    if (s.tier === 'trace') return verb ? `in the stack trace, and ${verb} since the last good launch` : 'in the stack trace';
    return 'listed as suspected in the crash report';
  };
  return [...byKey.values()]
    .sort((a, b) => (b.isCause - a.isCause) || TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier))
    .map((s) => ({ ...s, why: why(s), fixes: suspectFixes(s) }));
}

/** The words after "Cause:" when a rule decided. */
function ruleVerdict(r) {
  const m = r.mods?.[0]?.title;
  switch (r.cause) {
    case 'mixin-failed': case 'mod-crashed': case 'mod-mismatch': case 'stack-trace': case 'suspected-mod': return m || r.short;
    case 'corrupt-jar': return `${m || 'A mod'} (the file is damaged)`;
    case 'java-version': return r.details?.needJava ? `Wrong Java version (needs Java ${r.details.needJava})` : 'Wrong Java version';
    case 'graphics-driver': return 'The graphics driver';
    case 'broken-config': return r.details?.configFile ? `A broken config file (${r.details.configFile})` : 'A broken config file';
    default: return r.short;
  }
}

const fixKey = (f) => `${f.kind === 'retry-off' ? 'disable' : f.kind}:${f.file || f.modId || f.query || f.path || ''}`;
function mergeFixes(...lists) {
  const out = [];
  const seen = new Set();
  for (const f of lists.flat()) {
    if (!f) continue;
    const k = fixKey(f);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(f);
  }
  return out;
}

/**
 * The verdict line and what goes right under it: { sure, label, text, why, change, changeText, fixes, others[] }.
 * others: up to two more suspects, only when Junction isn't sure.
 */
function buildVerdict(r, suspects, input) {
  const sure = !FALLBACK.has(r.cause) && r.confidence === 'high';
  const hasGoodLaunch = Array.isArray(input.changes);
  const changed = suspects.some((s) => s.change);
  const offerHunt = FALLBACK.has(r.cause) && !changed; // nothing to go on: test the mods half at a time
  const quiet = r.details?.noClearError ? 'The logs show no clear error' : '';
  const hunt = offerHunt ? { kind: 'hunt', label: 'Find the culprit' } : null;
  let subject = null;
  let text;
  let why = null;
  if (!FALLBACK.has(r.cause)) {
    text = ruleVerdict(r);
    subject = suspects.find((s) => s.isCause) || suspects.find((s) => s.tier === 'rule') || null;
  } else if (suspects.length) {
    subject = suspects[0];
    text = subject.title;
    if (subject.change) why = `${quiet || "The logs don't name the cause for sure"}, but ${subject.title} changed since the game last ran without crashing${subject.tier === 'changed-named' ? ', and the crash mentions it' : ''}. Go back to the version that worked, or turn it off and press Play again.`;
  } else {
    text = 'Not found in the logs';
    why = `${quiet || 'None of the known crash causes fit'}${hasGoodLaunch ? ' and no mod changed since the last good launch' : ''}. Find the culprit turns your mods off half at a time and asks after each try whether the game crashed, until one mod is left.`;
  }
  const causeChange = Boolean(subject?.isCause && subject.change);
  const lead = subject && (causeChange || !sure) ? subject.fixes : [];
  const fixes = mergeFixes(lead, sure || !FALLBACK.has(r.cause) ? r.fixes : [], hunt && !suspects.length ? [hunt] : []);
  const others = sure ? [] : suspects.filter((s) => s !== subject).slice(0, 2);
  return {
    sure,
    label: sure || !subject ? 'Cause' : 'Most likely cause', // "Cause: Not found in the logs", never "Most likely cause: …" for nothing
    text,
    why,
    suspect: subject ? { modId: subject.modId, title: subject.title, file: subject.file, layer: subject.layer, tier: subject.tier } : null,
    change: subject?.change || null,
    changeText: changeSentence(subject?.change),
    // The card's headline is the change itself when it is the cause ("This started after you turned off Fabric API").
    causeChange,
    // The one sentence under the headline.
    sentence: FALLBACK.has(r.cause) ? why || firstSentence(r.explanation) : r.sentence || firstSentence(r.explanation),
    fixes,
    others: others.map((s) => ({ modId: s.modId, title: s.title, file: s.file, layer: s.layer, installed: s.installed, enabled: s.enabled, tier: s.tier, why: s.why, change: s.change, changeText: changeSentence(s.change), fixes: s.fixes.slice(0, 2) })),
    hunt: offerHunt,
  };
}

/** Adds the suspects and the verdict to a rule's (or the fallback's) answer. */
function withVerdict(r, t, input) {
  const suspects = rankSuspects(r, t, input);
  const verdict = buildVerdict(r, suspects, input);
  const slim = (s) => ({ modId: s.modId, title: s.title, file: s.file, layer: s.layer, tier: s.tier, why: s.why, change: s.change ? { kind: s.change.kind, from: s.change.from, to: s.change.to } : null });
  return { ...r, verdict, suspects: suspects.map(slim) };
}

/**
 * input: { crashReport, latestLog, hsErr, output: texts (any may be empty), mods: the instance's mod list
 * ([{ file, fileName, modId, title, projectId, source, enabled, url, layer }]), packages: { prefixes, mixins } from crashfiles.js,
 * exitCode, changes: what changed since the last good launch (modchanges.diffMods; null when there was none) }.
 * Returns the plain-words answer (see the top of this file), with the ranked suspects and the verdict line.
 */
function analyzeCrash(input = {}) {
  // Names of mods that aren't installed now but were at the last good launch ("TCDCommons API", not "tcdcommons").
  // Carried on the list itself so every modInfo() call sees them; findMod() only looks at the installed ones.
  const known = (Array.isArray(input.changes) ? input.changes : []).map((c) => c.prev || c.now).filter((m) => m?.modId && m.title);
  input = { ...input, mods: Object.assign([...(Array.isArray(input.mods) ? input.mods : [])], { known }) };
  const t = gather(input);
  for (const rule of RULES) {
    let r = null;
    try { r = rule.test(t, input); } catch { r = null; } // one broken rule never hides the others
    if (r) return withVerdict(result({ cause: rule.cause, ...r }), t, input);
  }
  const evidence = relevantLines(t);
  const noClearError = !evidence.length && t.zone.some((l) => l.trim()); // there are logs, but nothing in them says what went wrong
  return withVerdict(result({
    cause: 'unknown',
    title: noClearError ? 'The logs show no clear error' : "We couldn't pin down what crashed the game",
    short: 'cause unknown',
    explanation: evidence.length
      ? 'None of the known crash causes fit. The lines below are the most likely clues: open the crash report, or copy the summary and share it with the modpack or mod authors.'
      : noClearError ? 'The logs show no clear error. Press Play again; if it keeps happening, try turning off the mods you added last.'
      : "The game closed with an error but left no crash report or log to read. Press Play again; if it keeps happening, try turning off the mods you added last.",
    evidence,
    details: { noClearError },
    confidence: 'low',
  }), t, input);
}

/** A short text for Copy summary, safe to paste anywhere (paths, tokens, ids and names hidden). */
function crashSummary(r, { instanceName, mcVersion, loader, exitCode, when, names = [] } = {}) {
  const out = [
    `Minecraft crash${instanceName ? ` in ${instanceName}` : ''}${mcVersion ? ` (Minecraft ${mcVersion}${loader ? `, ${loader}` : ''})` : ''}`,
    when ? `When: ${new Date(when).toISOString().replace('T', ' ').slice(0, 16)} UTC` : null,
    exitCode !== undefined && exitCode !== null ? `Exit code: ${exitCode}` : null,
    '',
    r.verdict ? `${r.verdict.label}: ${r.verdict.text}` : `Cause: ${r.title}`,
    r.verdict?.changeText || null,
    ...(r.verdict?.others || []).map((s, i) => `Other suspect ${i + 1}: ${s.title} (${s.why})`),
    `What the logs say: ${r.title}`,
    `Confidence: ${r.confidence}`,
    r.verdict?.why || r.explanation,
    r.mods?.length ? `Mods involved: ${r.mods.map((m) => `${m.title}${m.modId && m.modId !== m.title ? ` (${m.modId})` : ''}`).join(', ')}` : null,
    r.evidenceLines?.length ? '' : null,
    r.evidenceLines?.length ? 'Lines from the logs:' : null,
    ...(r.evidenceLines || []).map((l) => `  ${l}`),
    '',
    'Found by Junction\'s Crash Assistant.',
  ].filter((l) => l !== null);
  return scrub(out.join('\n'), { names });
}

module.exports = { analyzeCrash, crashSummary, scrub, findMod, loaderProblems, exceptionChain, framesOf, javaForClassVersion, rankSuspects, changeSentence, RULES };
