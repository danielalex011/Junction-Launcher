'use strict';
// What the mods themselves say they need: dependencies, version ranges and incompatibilities from neoforge.mods.toml /
// mods.toml / fabric.mod.json / quilt.mod.json (nested jars too), checked the way the loader checks them before the game starts.
// Pure apart from readJar (which only reads). When something can't be understood (an odd version, an unreadable jar),
// it counts as fine: a missed problem still shows in the game, a made-up one would stand between you and Play.
const { openJar } = require('./jarfile');
const { parseLooseJson } = require('./metadata');
const { GOES_WITH } = require('./modknow');

// ---- version ranges: Maven (Forge / NeoForge) ----------------------------------------------------

const QUALIFIERS = ['alpha', 'beta', 'milestone', 'rc', 'snapshot', '', 'sp'];
const ALIASES = { ga: '', final: '', release: '', cr: 'rc' };

/** Maven's ComparableVersion: a nested list of numbers (BigInt) and qualifiers. */
function mavenItems(version) {
  const v = String(version).toLowerCase();
  const root = [];
  let list = root;
  const stack = [root];
  let digit = false;
  let start = 0;
  const word = (s, followedByDigit) => {
    if (followedByDigit && s.length === 1) s = { a: 'alpha', b: 'beta', m: 'milestone' }[s] || s;
    return ALIASES[s] ?? s;
  };
  const item = (isDigit, s) => (isDigit ? BigInt(s) : word(s, false));
  const sub = () => { const next = []; list.push(next); list = next; stack.push(next); };
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '.' || c === '-') {
      list.push(i === start ? 0n : item(digit, v.slice(start, i)));
      start = i + 1;
      if (c === '-') sub();
    } else if (/\d/.test(c)) {
      if (!digit && i > start) { list.push(word(v.slice(start, i), true)); start = i; sub(); }
      digit = true;
    } else {
      if (digit && i > start) { list.push(BigInt(v.slice(start, i))); start = i; sub(); }
      digit = false;
    }
  }
  if (v.length > start) list.push(item(digit, v.slice(start)));
  const isNull = (x) => (typeof x === 'bigint' ? x === 0n : typeof x === 'string' ? x === '' : x.length === 0);
  for (let i = stack.length - 1; i >= 0; i--) { // drop trailing zeros / release qualifiers: 1.0.0 = 1
    const l = stack[i];
    for (let j = l.length - 1; j >= 0; j--) {
      if (isNull(l[j])) l.splice(j, 1); else if (!Array.isArray(l[j])) break;
    }
  }
  return root;
}

const qualifierKey = (q) => { const i = QUALIFIERS.indexOf(q); return i === -1 ? `${QUALIFIERS.length}-${q}` : String(i); };
const sign = (a, b) => (a > b ? 1 : a < b ? -1 : 0);

function compareItem(a, b) {
  if (a === undefined) return b === undefined ? 0 : -compareItem(b, undefined);
  if (typeof a === 'bigint') {
    if (b === undefined) return a === 0n ? 0 : 1;
    return typeof b === 'bigint' ? sign(a, b) : 1;
  }
  if (typeof a === 'string') {
    if (b === undefined) return sign(qualifierKey(a), qualifierKey(''));
    return typeof b === 'string' ? sign(qualifierKey(a), qualifierKey(b)) : -1;
  }
  if (b === undefined) { for (const x of a) { const c = compareItem(x, undefined); if (c) return c; } return 0; }
  if (typeof b === 'bigint') return -1;
  if (typeof b === 'string') return 1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) { const c = compareItem(a[i], b[i]); if (c) return c; }
  return 0;
}

const mavenCompare = (a, b) => compareItem(mavenItems(a), mavenItems(b));

/** "[1.0,2.0),[3,)" -> [{ lo, loIn, hi, hiIn }], or null for "any version" (empty, "*", or a bare version, which Maven only recommends). */
function parseRange(range) {
  const text = String(range || '').trim();
  if (!text || !/^[[(]/.test(text)) return null;
  const parts = [];
  const re = /([[(])([^\][()]*)([\])])/g;
  for (let m; (m = re.exec(text));) {
    const [, open, body, close] = m;
    const comma = body.indexOf(',');
    if (comma === -1) { if (body.trim()) parts.push({ lo: body.trim(), loIn: true, hi: body.trim(), hiIn: true }); continue; }
    parts.push({ lo: body.slice(0, comma).trim() || null, loIn: open === '[', hi: body.slice(comma + 1).trim() || null, hiIn: close === ']' });
  }
  return parts.length ? parts : null;
}

const belowPart = (v, p) => p.lo !== null && (p.loIn ? mavenCompare(v, p.lo) < 0 : mavenCompare(v, p.lo) <= 0);
const abovePart = (v, p) => p.hi !== null && (p.hiIn ? mavenCompare(v, p.hi) > 0 : mavenCompare(v, p.hi) >= 0);

function inMaven(version, range) {
  const parts = parseRange(range);
  return !parts || parts.some((p) => !belowPart(version, p) && !abovePart(version, p));
}

// ---- version predicates: Fabric -------------------------------------------------------------------

function semver(v) {
  const m = /^(\d+(?:\.(?:\d+|[xX*]))*)(?:-([0-9A-Za-z.-]*))?(?:\+.*)?$/.exec(String(v).trim());
  if (!m) return null;
  const raw = m[1].split('.');
  const wild = raw.findIndex((n) => !/^\d+$/.test(n));
  return { nums: (wild === -1 ? raw : raw.slice(0, wild)).map(Number), wild: wild !== -1, pre: m[2] === undefined ? null : m[2].split('.').filter(Boolean) };
}

function semverCompare(a, b) {
  for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i++) { const d = sign(a.nums[i] || 0, b.nums[i] || 0); if (d) return d; }
  if (!a.pre || !b.pre) return (a.pre ? -1 : 0) + (b.pre ? 1 : 0);
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (a.pre[i] === undefined) return -1;
    if (b.pre[i] === undefined) return 1;
    const n = /^\d+$/.test(a.pre[i]) && /^\d+$/.test(b.pre[i]);
    const d = n ? sign(Number(a.pre[i]), Number(b.pre[i])) : sign(a.pre[i], b.pre[i]);
    if (d) return d;
  }
  return 0;
}

/**
 * `exact`: as Fabric Loader does it, a version that isn't a semantic one ("mc1.20.1-0.5.8", "1.1.3d") matches only the very
 * same text under an operator that includes "equal". Otherwise (not verified) it counts as fine.
 */
function onePredicate(version, term, exact = false) {
  const m = /^(>=|<=|>|<|=|~|\^)?\s*(.*)$/.exec(term);
  const op = m[1] || '=';
  const want = m[2].trim();
  if (!want || want === '*') return true;
  const w = semver(want);
  const v = semver(version);
  if (!w || !v) {
    if (exact) return op !== '>' && op !== '<' && version === want;
    return op === '=' ? (!w ? version === want : true) : true;
  }
  if (w.wild) return w.nums.every((n, i) => (v.nums[i] || 0) === n);
  const c = semverCompare(v, w);
  if (op === '>=') return c >= 0;
  if (op === '<=') return c <= 0;
  if (op === '>') return c > 0;
  if (op === '<') return c < 0;
  if (op === '~') return c >= 0 && v.nums[0] === w.nums[0] && (v.nums[1] || 0) === (w.nums[1] || 0);
  if (op === '^') return c >= 0 && v.nums[0] === w.nums[0];
  return c === 0;
}

const alternatives = (predicate) => (Array.isArray(predicate) ? predicate : [predicate]).filter((p) => typeof p === 'string');
const terms = (p) => p.replace(/(>=|<=|>|<|=|~|\^)\s+/g, '$1').trim().split(/\s+/);

/** Fabric: a string is "all of these" (space separated), a list is "any of these". */
function inFabric(version, predicate) {
  const any = alternatives(predicate);
  if (!any.length) return true;
  return any.some((p) => terms(p).every((t) => onePredicate(version, t, true)));
}

/** A bare version in quilt.mod.json means "this or newer, same major": "1.2.0" is "^1.2.0". */
const quiltTerm = (t) => { const s = String(t).trim(); return /^v?\d/.test(s) && !/\.[xX*]/.test(s) ? `^${s}` : s; };

/** Quilt's "versions": a specifier, a list ("any of"), or { any: [...] } / { all: [...] }. */
function inQuilt(version, range) {
  if (range === undefined || range === null || range === '') return true;
  if (Array.isArray(range)) return !range.length || range.some((r) => inQuilt(version, r));
  if (typeof range === 'object') return range.any ? inQuilt(version, range.any) : (range.all || []).every((r) => inQuilt(version, r));
  return onePredicate(version, quiltTerm(range));
}

/** Whether a range lets every version in. */
const anyVersion = (range) => !range || range === '*' || (Array.isArray(range) && (!range.length || range.includes('*')));

/** Whether `version` is in a dependency's range. An unknown version counts as inside. */
const satisfies = (version, dep) => !version || (dep.format === 'fabric' ? inFabric(version, dep.range) : dep.format === 'quilt' ? inQuilt(version, dep.range) : inMaven(version, dep.range));

/** Whether `version` lies under what one Fabric / Quilt term asks for (so only a newer one could do). */
function underTerm(version, term) {
  const m = /^(>=|<=|>|<|=|~|\^)?\s*(.*)$/.exec(term);
  if (m[1] === '<' || m[1] === '<=') return false;
  const w = semver(m[2]);
  const v = semver(version);
  if (!w || !v) return false;
  if (w.wild) { for (let i = 0; i < w.nums.length; i++) { const d = sign(v.nums[i] || 0, w.nums[i]); if (d) return d < 0; } return false; }
  const c = semverCompare(v, w);
  return m[1] === '>' ? c <= 0 : c < 0;
}

function underRange(version, range, format) {
  if (Array.isArray(range)) return range.length > 0 && range.every((r) => underRange(version, r, format));
  if (range && typeof range === 'object') return range.any ? underRange(version, range.any, format) : (range.all || []).some((r) => underRange(version, r, format));
  if (typeof range !== 'string') return false;
  return terms(range).some((t) => underTerm(version, format === 'quilt' ? quiltTerm(t) : t));
}

/** The version is too old for this range (rather than too new). */
function tooOld(version, dep) {
  if (dep.format === 'maven') { const p = parseRange(dep.range); return Boolean(p) && p.every((x) => !abovePart(version, x)); }
  return underRange(version, dep.range, dep.format);
}

/** A Quilt range as words. */
const quiltText = (r) => (Array.isArray(r) ? r.map(quiltText).join(' or ') : r && typeof r === 'object' ? (r.any ? quiltText(r.any) : (r.all || []).map(quiltText).join(' and ')) : String(r));

/** A range in words: "9.9.2 or newer". */
function rangeText(dep) {
  if (dep.format === 'fabric' || dep.format === 'quilt') {
    if (anyVersion(dep.range)) return 'any version';
    return `version ${dep.format === 'quilt' ? quiltText(dep.range) : alternatives(dep.range).join(' or ')}`;
  }
  const parts = parseRange(dep.range);
  if (!parts) return 'any version';
  return parts.map((p) => {
    if (p.lo !== null && p.lo === p.hi) return `exactly ${p.lo}`;
    const lo = p.lo === null ? null : p.loIn ? `${p.lo} or newer` : `newer than ${p.lo}`;
    const hi = p.hi === null ? null : p.hiIn ? `${p.hi} or older` : `older than ${p.hi}`;
    return lo && hi ? `${lo}, but ${hi}` : lo || hi || 'any version';
  }).join(', or ');
}

// ---- reading jars ----------------------------------------------------------------------------------

/** The part of TOML that mods.toml files use: [[tables]] with key = value lines. */
/**
 * `mods = [ { modId = 'x', version = '1' }, ]` (an array of inline tables, which some jars use instead of [[mods]]):
 * cut out of the text and returned as [[mods]] blocks, so the line reader below sees the usual form.
 */
function inlineTableArrays(text) {
  const blocks = [];
  let out = '';
  let i = 0;
  const head = /^[ \t]*["']?([A-Za-z0-9_.-]+)["']?[ \t]*=[ \t]*\[\s*\{/gm;
  for (let m = head.exec(text); m; m = head.exec(text)) {
    let j = m.index + m[0].length - 1; // at the first "{"
    const items = [];
    let depth = 0; let quote = null; let start = -1; let ok = false;
    for (; j < text.length; j++) {
      const c = text[j];
      if (quote) { if (c === '\\' && quote === '"') j++; else if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === '{') { if (depth++ === 0) start = j + 1; }
      else if (c === '}') { if (--depth === 0) items.push(text.slice(start, j)); }
      else if (c === ']' && depth === 0) { ok = true; break; }
    }
    if (!ok) break;
    out += text.slice(i, m.index);
    i = j + 1;
    head.lastIndex = i;
    for (const body of items) {
      const lines = [`[[${m[1]}]]`];
      const kv = /([A-Za-z0-9_-]+)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*'|[^,}\n]+)/g;
      for (let p = kv.exec(body); p; p = kv.exec(body)) lines.push(`${p[1]} = ${p[2].trim()}`);
      blocks.push(lines.join('\n'));
    }
  }
  return { text: out + text.slice(i), blocks };
}

function tomlTables(text) {
  const stripped = String(text).replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '""');
  const { text: rest, blocks } = inlineTableArrays(stripped);
  const clean = [rest, ...blocks].join('\n'); // the cut-out tables go last, so later top-level keys stay top-level
  const tables = [{ name: '', kv: {} }];
  for (const line of clean.split(/\r?\n/)) {
    const head = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (head) { tables.push({ name: head[1].replace(/["'\s]/g, ''), kv: {} }); continue; }
    const kv = /^\s*["']?([A-Za-z0-9_-]+)["']?\s*=\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^#]*))/.exec(line);
    if (kv) tables[tables.length - 1].kv[kv[1]] = (kv[2] ?? kv[3] ?? kv[4] ?? '').trim();
  }
  return tables;
}

function tomlMods(text, manifest) {
  const tables = tomlTables(text);
  return tables.filter((t) => t.name === 'mods' && t.kv.modId).map((t) => {
    let version = t.kv.version || '1';
    if (version.includes('${')) version = /^Implementation-Version:\s*(.+?)\s*$/m.exec(manifest || '')?.[1] || null;
    const deps = tables.filter((d) => d.name === `dependencies.${t.kv.modId}` && d.kv.modId).map((d) => {
      const type = String(d.kv.type || (d.kv.mandatory === 'false' ? 'optional' : 'required')).toLowerCase();
      return { modId: d.kv.modId, type, range: d.kv.versionRange || '', side: String(d.kv.side || 'BOTH').toUpperCase(), reason: d.kv.reason || null, format: 'maven' };
    }).filter((d) => d.side !== 'SERVER');
    return { modId: t.kv.modId, name: t.kv.displayName || t.kv.modId, version, deps };
  });
}

function fabricMod(text) {
  const j = parseLooseJson(text);
  if (!j?.id) return [];
  const list = (o, type) => Object.entries(o && typeof o === 'object' ? o : {}).map(([modId, range]) => ({ modId, type, range, format: 'fabric', reason: null }));
  return [{
    modId: j.id, name: j.name || j.id, version: typeof j.version === 'string' && !j.version.includes('${') ? j.version : null,
    provides: Array.isArray(j.provides) ? j.provides.filter((p) => typeof p === 'string') : [],
    serverOnly: j.environment === 'server',
    deps: [...list(j.depends, 'required'), ...list(j.breaks, 'incompatible'), ...list(j.conflicts, 'discouraged')],
  }];
}

const bareId = (id) => String(id).slice(String(id).lastIndexOf(':') + 1); // "group:modid" -> "modid"

/**
 * One entry of quilt.mod.json's depends / breaks: "modid", { id, versions, optional, unless }, or a list of those (for depends
 * "any of them", for breaks "all of them"). null for an entry that only concerns servers, or can't be read.
 */
function quiltDep(entry, type) {
  if (Array.isArray(entry)) {
    const parts = entry.map((e) => quiltDep(e, type)).filter(Boolean);
    if (!parts.length) return null;
    return parts.length === 1 ? parts[0] : { ...parts[0], [type === 'incompatible' ? 'all' : 'any']: parts };
  }
  const o = typeof entry === 'string' ? { id: entry } : entry;
  if (!o || typeof o.id !== 'string' || ['server', 'dedicated_server'].includes(o.environment)) return null;
  const unless = o.unless ? [].concat(o.unless).map((u) => quiltDep(u, 'required')).filter(Boolean) : [];
  return {
    modId: bareId(o.id), type: type === 'required' && o.optional ? 'optional' : type, range: o.versions ?? '*', format: 'quilt',
    reason: typeof o.reason === 'string' ? o.reason : null, ...(unless.length ? { unless } : {}),
  };
}

function quiltMod(text) {
  const j = parseLooseJson(text);
  const q = j?.quilt_loader;
  if (!q?.id) return [];
  const list = (entries, type) => (Array.isArray(entries) ? entries : []).map((e) => quiltDep(e, type)).filter(Boolean);
  return [{
    modId: q.id, name: q.metadata?.name || q.id, version: typeof q.version === 'string' && !q.version.includes('${') ? q.version : null,
    provides: (Array.isArray(q.provides) ? q.provides : []).map((p) => (typeof p === 'string' ? bareId(p) : p?.id ? { id: bareId(p.id), version: p.version || null } : null)).filter(Boolean),
    serverOnly: j.minecraft?.environment === 'dedicated_server',
    deps: [...list(q.depends, 'required'), ...list(q.breaks, 'incompatible')],
  }];
}

/**
 * Everything a jar declares, for every loader it supports: { neoforge: [mod], forge: [mod], fabric: [mod], quilt: [mod],
 * nested: [same shape] }. null when the file can't be opened.
 */
function readJar(file, depth = 0) {
  let zip;
  try { zip = openJar(file); } catch { return null; }
  const read = (name) => zip.read(name)?.toString('utf8').replace(/^﻿/, '') ?? null;
  const manifest = read('META-INF/MANIFEST.MF');
  const out = {};
  const attempt = (key, name, fn) => { const t = read(name); if (t === null) return; try { out[key] = fn(t); } catch { out[key] = []; } };
  attempt('neoforge', 'META-INF/neoforge.mods.toml', (t) => tomlMods(t, manifest));
  attempt('forge', 'META-INF/mods.toml', (t) => tomlMods(t, manifest));
  attempt('fabric', 'fabric.mod.json', fabricMod);
  attempt('quilt', 'quilt.mod.json', quiltMod);
  const paths = new Set();
  for (const [name, pick] of [['META-INF/jarjar/metadata.json', (j) => j.jars?.map((x) => x.path)], ['fabric.mod.json', (j) => j.jars?.map((x) => x.file)], ['quilt.mod.json', (j) => j.quilt_loader?.jars]]) {
    const t = read(name);
    if (t) { try { for (const p of pick(parseLooseJson(t)) || []) if (typeof p === 'string') paths.add(p); } catch { /* unreadable: no nested jars */ } }
  }
  const nested = [];
  if (depth < 4) {
    for (const p of paths) {
      const data = zip.read(p);
      if (!data) continue;
      try { const inner = readJar(data, depth + 1); if (inner) nested.push(inner); } catch { /* a broken nested jar */ }
    }
  }
  if (nested.length) out.nested = nested;
  return out;
}

// ---- the check -------------------------------------------------------------------------------------

/** 1.20.4 and older NeoForge still reads mods.toml. */
const oldToml = (mc) => { const m = /^1\.(\d+)(?:\.(\d+))?$/.exec(String(mc)); return Boolean(m) && (Number(m[1]) < 20 || (Number(m[1]) === 20 && Number(m[2] || 0) < 5)); };

const CONNECTOR_IDS = ['connector', 'connectormod'];
/** Sinytra Connector lets NeoForge (and Forge on 1.20.1) load Fabric mods. */
const takesConnector = (loader) => loader === 'neoforge' || loader === 'forge';

/** The mods the loader of `env` reads from a jar. */
function modsFor(jar, env) {
  if (env.loader === 'neoforge') return jar.neoforge || (oldToml(env.mcVersion) ? jar.forge : null) || null;
  if (env.loader === 'forge') return jar.forge || null;
  if (env.loader === 'fabric') return jar.fabric || null;
  if (env.loader === 'quilt') return jar.quilt || jar.fabric || null;
  return null;
}

const isRelease = (mc) => /^\d+\.\d+(\.\d+)?$/.test(String(mc));

function builtins(env) {
  // A snapshot or pre-release: the loaders give those names of their own, so no mod's range is judged against it.
  const out = new Map([['minecraft', isRelease(env.mcVersion) ? env.mcVersion : null]]);
  const v = String(env.loaderVersion || '').replace(`${env.mcVersion}-`, '') || null;
  if (env.loader === 'neoforge') { out.set('neoforge', v); if (oldToml(env.mcVersion)) out.set('forge', v); }
  if (env.loader === 'forge') out.set('forge', v);
  if (env.loader === 'fabric') { out.set('fabricloader', v); out.set('mixinextras', null); } // ships inside Fabric Loader, whatever copy a mod bundles
  for (const id of ['java', 'javafml', 'fml', 'mcp', 'lowcodefml']) out.set(id, null);
  if (env.loader === 'quilt') { out.set('quilt_loader', v); out.set('fabricloader', null); out.set('mixinextras', null); }
  return out;
}

/**
 * Which mods the loader ends up with. `files`: [{ rel, jar }] (switched-on mods only).
 * Returns { provided: Map modId -> { modId, name, version, rel, nested, deps }, duplicates: [{ modId, rels }], active: [provider] }.
 */
function collect(files, env) {
  const provided = new Map();
  const dupes = new Map();
  const active = [];
  // Sinytra Connector: Fabric mods load too. Their ids count as present; their own requirements are Connector's business.
  const connector = takesConnector(env.loader) && files.some((f) => /^mods\/connector-\d/i.test(f.rel)
    || (f.jar && (modsFor(f.jar, env) || []).some((m) => CONNECTOR_IDS.includes(m.modId))));
  const modsOf = (jar) => modsFor(jar, env) || (connector && jar.fabric ? jar.fabric.map((m) => ({ ...m, deps: [] })) : []);
  const alias = (m, p) => {
    for (const x of m.provides || []) {
      const id = typeof x === 'string' ? x : x.id;
      if (!provided.has(id)) provided.set(id, { ...p, modId: id, version: x.version || p.version, alias: true, deps: [] });
    }
  };
  for (const f of files) {
    for (const m of f.jar ? modsOf(f.jar) : []) {
      if (m.serverOnly) continue;
      const p = { modId: m.modId, name: m.name, version: m.version, rel: f.rel, nested: false, deps: m.deps };
      const had = provided.get(m.modId);
      if (had && !had.alias) { if (had.rel !== f.rel) dupes.set(m.modId, [...new Set([...(dupes.get(m.modId) || [had.rel]), f.rel])]); continue; }
      provided.set(m.modId, p);
      active.push(p);
      alias(m, p);
    }
  }
  // Nested jars: a mod that is also installed on its own wins; between nested copies the highest version does.
  const inner = new Map();
  const walk = (jar, rel) => {
    for (const n of jar.nested || []) {
      for (const m of modsOf(n)) {
        if (m.serverOnly) continue;
        const best = inner.get(m.modId);
        if (!best || (m.version && (!best.version || mavenCompare(m.version, best.version) > 0))) inner.set(m.modId, { modId: m.modId, name: m.name, version: m.version, rel, nested: true, deps: m.deps, provides: m.provides });
      }
      walk(n, rel);
    }
  };
  for (const f of files) if (f.jar) walk(f.jar, f.rel);
  for (const [id, p] of inner) {
    if (provided.has(id) && !provided.get(id).alias) continue;
    provided.set(id, p);
    active.push(p);
    alias(p, p);
  }
  return { provided, duplicates: [...dupes].map(([modId, rels]) => ({ modId, rels })), active };
}

// NeoForge 21.1 (Minecraft 1.21.1) still accepts a mod made for 1.21 / NeoForge 21.0 (FML's version support matrix).
const ALSO_ACCEPTED = { minecraft: '1.21', neoforge: '21.0.167' };
const acceptedAsOlder = (dep, env) => env.loader === 'neoforge' && env.mcVersion === '1.21.1' && Object.hasOwn(ALSO_ACCEPTED, dep.modId) && satisfies(ALSO_ACCEPTED[dep.modId], dep);

const requires = (mods, id) => mods.some((m) => (m.deps || []).some((d) => d.modId === id && d.type === 'required'));

/** The loaders a jar is built for, going by the descriptions it carries. Empty when it carries none. */
function jarLoaders(jar) {
  const out = ['fabric', 'quilt', 'neoforge'].filter((k) => jar?.[k]);
  // NeoForge for 1.20.4 and older wrote mods.toml too: what it requires says which of the two it is.
  if (jar?.forge) out.push(requires(jar.forge, 'neoforge') && !requires(jar.forge, 'forge') ? 'neoforge' : 'forge');
  return [...new Set(out)];
}

/**
 * Why the loader of `env` could never load this jar, going by the jar itself: { kind: 'vanilla' | 'loader' | 'minecraft', loaders,
 * dep? }. null when it can, or when the jar doesn't say. `connector`: Sinytra Connector is installed.
 */
function jarMisfit(jar, env, { connector = false } = {}) {
  const loaders = jar ? jarLoaders(jar) : [];
  if (!loaders.length) return null;
  if (!['neoforge', 'forge', 'fabric', 'quilt'].includes(env.loader)) return { kind: 'vanilla', loaders };
  let mods = modsFor(jar, env);
  if (mods && mods === jar.forge) {
    const other = env.loader === 'forge' ? 'neoforge' : env.mcVersion !== '1.20.1' ? 'forge' : null;
    if (other && requires(mods, other) && !requires(mods, env.loader)) mods = null;
  }
  if (!mods) return connector && jar.fabric && takesConnector(env.loader) ? null : { kind: 'loader', loaders };
  if (!isRelease(env.mcVersion)) return null; // snapshots: the loaders rename them, so no guessing
  for (const m of mods) {
    for (const d of m.deps || []) if (d.modId === 'minecraft' && d.type === 'required' && !satisfies(env.mcVersion, d) && !acceptedAsOlder(d, env)) return { kind: 'minecraft', loaders, dep: d };
  }
  return null;
}

const asVersion = (version, range) => Boolean(version) && inFabric(version, range);
const applies = (rule, mod, env) => rule.mod === mod.modId && rule.mc.includes(env.mcVersion) && (!rule.loaders || rule.loaders.includes(env.loader)) && asVersion(mod.version, rule.versions);

/** What Junction knows a mod needs although the mod doesn't say so (modknow.js). */
function knownDeps(mod, env) {
  return GOES_WITH.filter((r) => applies(r, mod, env) && !(mod.deps || []).some((d) => d.modId === r.with))
    .map((r) => ({ modId: r.with, type: 'required', range: r.range, format: 'fabric', reason: null, known: true }));
}

/** Every dependency of every mod the loader ends up with, next to what is there for it: [{ mod, dep, find }]. */
function declared(files, env) {
  const { provided, duplicates, active } = collect(files, env);
  const base = builtins(env);
  const loaderName = { neoforge: 'NeoForge', forge: 'Forge' }[env.loader] || 'the mod loader';
  const find = (modId) => {
    if (!base.has(modId)) return provided.get(modId) || null;
    return { modId, name: modId === 'minecraft' ? 'Minecraft' : loaderName, version: base.get(modId), rel: null };
  };
  const rows = active.flatMap((mod) => [...(mod.deps || []), ...knownDeps(mod, env)].map((dep) => ({ mod, dep, find })));
  return { provided, duplicates, rows };
}

const brief = (p) => ({ modId: p.modId, name: p.name, version: p.version, rel: p.rel, nested: Boolean(p.nested) });

/** The other mod a "doesn't go with" entry is about, when it is here in a version it names; else null. */
function clashesWith(mod, dep, find) {
  const have = find(dep.modId);
  if (!have || !have.rel || have.rel === mod.rel) return null;
  // A range only narrows it down when the other mod's version is known.
  return (have.version ? satisfies(have.version, dep) : anyVersion(dep.range)) ? have : null;
}

/** Whether one dependency is met as things are. */
function met(dep, find, env) {
  const have = find(dep.modId);
  if (!have) return dep.type === 'optional';
  return satisfies(have.version, dep) || (!have.rel && acceptedAsOlder(dep, env));
}

/** Quilt's "unless": the entry doesn't count while one of these is there. */
const excused = (dep, find) => (dep.unless || []).some((u) => { const have = find(u.modId); return Boolean(have) && satisfies(have.version, u); });

/**
 * What the loader would refuse to start with. Problems:
 *   { kind: 'missing', modId, dep, by }            by needs modId, which isn't there
 *   { kind: 'version', modId, dep, by, have }      have is the wrong version (have.rel null: Minecraft or the loader itself)
 *   { kind: 'incompatible', modId, dep, by, have } by says it can't run next to have
 *   { kind: 'duplicate', modId, rels }             the same mod ID twice
 * `by` and `have` are providers: { modId, name, version, rel }.
 */
function checkMods(files, env) {
  if (!['neoforge', 'forge', 'fabric', 'quilt'].includes(env.loader)) return [];
  const { provided, duplicates, rows } = declared(files, env);
  const problems = duplicates.map((d) => ({ kind: 'duplicate', ...d, name: provided.get(d.modId)?.name || d.modId }));
  const seen = new Set();
  for (const { mod, dep, find } of rows) {
    if (excused(dep, find)) continue;
    let kind = null;
    let have = find(dep.modId);
    if (dep.type === 'incompatible') {
      have = clashesWith(mod, dep, find);
      if (have && (!dep.all || dep.all.every((d) => !excused(d, find) && clashesWith(mod, d, find)))) kind = 'incompatible';
    } else if (dep.type === 'required' || dep.type === 'optional') {
      const ok = dep.any ? dep.any.some((d) => excused(d, find) || met(d, find, env)) : met(dep, find, env);
      if (!ok) kind = have ? 'version' : 'missing';
    }
    if (!kind) continue;
    const key = `${kind}:${mod.modId}:${dep.modId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push({ kind, modId: dep.modId, dep, by: brief(mod), ...(have ? { have: brief(have) } : {}) });
  }
  return problems;
}

/**
 * Pairs their authors advise against but the loader still starts: NeoForge "discouraged" and Fabric "conflicts".
 * [{ kind: 'discouraged', modId, dep, by, have }]
 */
function discouraged(files, env) {
  if (!['neoforge', 'forge', 'fabric', 'quilt'].includes(env.loader)) return [];
  const out = new Map();
  for (const { mod, dep, find } of declared(files, env).rows) {
    if (dep.type !== 'discouraged') continue;
    const have = clashesWith(mod, dep, find);
    if (have) out.set(`${mod.modId}:${dep.modId}`, { kind: 'discouraged', modId: dep.modId, dep, by: brief(mod), have: brief(have) });
  }
  return [...out.values()];
}

/** A version without its build part ("1.8.14-beta.1+mc1.21.1" -> "1.8.14-beta.1"). */
const plainVersion = (v) => String(v || '').replace(/\+.*$/, '');

/** One plain sentence per problem. */
function problemText(p) {
  if (p.dep?.known && (p.kind === 'missing' || p.kind === 'version')) {
    // Junction's own note (modknow.js): the mod says nothing, so the sentence says which line of the other mod it goes with.
    const line = /^\d+(\.\d+)*\.x$/.test(p.dep.range) ? p.dep.range.slice(0, -2) : rangeText(p.dep).replace(/^version /, '');
    const other = p.kind === 'version' ? p.have.name : p.modId;
    const now = p.kind === 'version' ? `${plainVersion(p.have.version)} is installed` : `${other} isn't installed`;
    return `${p.by.name} ${plainVersion(p.by.version)} only works with ${other} ${line}, but ${now}.`;
  }
  if (p.kind === 'duplicate') return `${p.name} is installed twice (${p.rels.map((r) => r.replace(/^mods\//, '')).join(' and ')}).`;
  if (p.kind === 'missing') return `${p.by.name} needs ${p.dep.any ? p.dep.any.map((d) => d.modId).join(' or ') : `${p.modId} (${rangeText(p.dep)})`}, which isn't installed.`;
  if (p.kind === 'incompatible') return `${p.by.name} doesn't work together with ${p.have.name}.`;
  if (p.kind === 'discouraged') return `${p.by.name} advises against using it with ${p.have.name}${p.dep.reason ? `: ${String(p.dep.reason).replace(/\.?\s*$/, '')}` : ''}.`;
  return `${p.by.name} needs ${p.have.name} ${rangeText(p.dep)}, but ${p.have.version} is ${p.have.rel ? 'installed' : 'what this instance uses'}.`;
}

module.exports = { mavenCompare, inMaven, inFabric, inQuilt, satisfies, tooOld, rangeText, tomlTables, tomlMods, readJar, modsFor, jarLoaders, jarMisfit, CONNECTOR_IDS, collect, checkMods, discouraged, problemText };
