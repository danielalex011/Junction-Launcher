'use strict';
// What mods' compiled code really uses of each other. A mod can say it works with any version of another and then call a
// method, field or class that the installed one doesn't have, which crashes the game when that code runs.
//
// This is evidence, not certainty: code for an optional pairing may never run. So references are left out where that is the
// usual case (mixins, data generators, the other loader's half of a merged jar), a missing class is only blamed on a mod
// whose own package it clearly is, and anything the game or the loader provides counts as there.
const fsp = require('fs').promises;
const { openJar } = require('./jarfile');
const { modsFor } = require('./modreqs');

// Packages that come with the game, the loader or the libraries next to them: never looked up among the mods.
const PLATFORM = /^(java|javax|jdk|sun|net\/minecraft|com\/mojang|net\/neoforged|net\/minecraftforge|net\/fabricmc|org\/quiltmc|cpw\/mods|org\/spongepowered|org\/objectweb|org\/slf4j|org\/apache|org\/lwjgl|org\/joml|it\/unimi|com\/google|io\/netty|kotlin|kotlinx|scala|com\/electronwill|org\/jetbrains|org\/intellij|oshi|com\/llamalad7\/mixinextras)\//;
const OBJECT_METHODS = new Set(['equals', 'hashCode', 'toString', 'getClass', 'notify', 'notifyAll', 'wait', 'clone', 'finalize']);
const DATAGEN_SUPER = /^(net\/minecraft\/data\/|net\/neoforged\/neoforge\/common\/data\/|net\/minecraftforge\/common\/data\/|net\/fabricmc\/fabric\/api\/datagen\/)/;
const MIXIN = 'Lorg/spongepowered/asm/mixin/Mixin;';

// ---- one compiled class ---------------------------------------------------------------------------

/** { name, superName, interfaces, members ("name(desc)" for methods, "name:desc" for fields), mixin: [targets] | null, memberRefs, mentions }, or null. */
function parseClass(buf) {
  if (!buf || buf.length < 10 || buf.readUInt32BE(0) !== 0xcafebabe) return null;
  const count = buf.readUInt16BE(8);
  const pool = new Array(count);
  let at = 10;
  for (let i = 1; i < count; i++) {
    const tag = buf[at++];
    if (tag === 1) { const n = buf.readUInt16BE(at); pool[i] = { tag, s: buf.toString('utf8', at + 2, at + 2 + n) }; at += 2 + n; }
    else if (tag === 7) { pool[i] = { tag, a: buf.readUInt16BE(at) }; at += 2; }
    else if (tag === 8 || tag === 16 || tag === 19 || tag === 20) at += 2;
    else if (tag === 15) at += 3;
    else if (tag === 5 || tag === 6) { at += 8; i++; }
    else if (tag >= 9 && tag <= 12) { pool[i] = { tag, a: buf.readUInt16BE(at), b: buf.readUInt16BE(at + 2) }; at += 4; }
    else if (tag === 3 || tag === 4 || tag === 17 || tag === 18) at += 4;
    else return null; // an unknown entry: its length is unknown too
  }
  const text = (i) => pool[i]?.s ?? '';
  const className = (i) => (pool[i] ? text(pool[i].a) : null);
  const out = { name: null, superName: null, interfaces: [], members: [], mixin: null, memberRefs: [], mentions: new Set() };
  for (const e of pool) {
    if (!e) continue;
    if (e.tag === 7) { const n = text(e.a); const m = n[0] === '[' ? /^\[+L([^;]+);$/.exec(n)?.[1] : n; if (m) out.mentions.add(m); }
    else if (e.tag === 1) { if (e.s.includes(';')) for (const m of e.s.matchAll(/L([\w$/]+)[;<]/g)) out.mentions.add(m[1]); }
    else if (e.tag >= 9 && e.tag <= 11) {
      const owner = className(e.a);
      const nat = pool[e.b];
      if (owner && owner[0] !== '[' && nat) out.memberRefs.push([owner, `${text(nat.a)}${e.tag === 9 ? ':' : ''}${text(nat.b)}`]);
    }
  }
  try {
    const u2 = () => { const v = buf.readUInt16BE(at); at += 2; return v; };
    const skipAttribute = () => { at += 2; at += 4 + buf.readUInt32BE(at); };
    u2();
    out.name = className(u2());
    out.superName = className(u2());
    for (let n = u2(); n; n--) out.interfaces.push(className(u2()));
    for (const field of [true, false]) {
      for (let n = u2(); n; n--) {
        u2();
        const name = text(u2());
        out.members.push(`${name}${field ? ':' : ''}${text(u2())}`);
        for (let a = u2(); a; a--) skipAttribute();
      }
    }
    for (let a = u2(); a; a--) {
      const kind = text(u2());
      const length = buf.readUInt32BE(at);
      const end = at + 4 + length;
      at += 4;
      if (kind === 'RuntimeInvisibleAnnotations' || kind === 'RuntimeVisibleAnnotations') {
        const value = () => {
          const tag = String.fromCharCode(buf[at++]);
          if (tag === '[') { const list = []; for (let n = u2(); n; n--) list.push(value()); return list; }
          if (tag === '@') return annotation();
          if (tag === 'e') { at += 4; return null; }
          return text(u2());
        };
        const annotation = () => {
          const type = text(u2());
          const values = {};
          for (let n = u2(); n; n--) { const key = text(u2()); values[key] = value(); }
          return { type, values };
        };
        for (let n = u2(); n; n--) {
          const an = annotation();
          if (an.type !== MIXIN) continue;
          out.mixin = [
            ...[].concat(an.values.value || []).map((s) => /^L(.+);$/.exec(s)?.[1]),
            ...[].concat(an.values.targets || []).map((s) => String(s).replace(/^L|;$/g, '').replace(/\./g, '/')),
          ].filter(Boolean);
        }
      }
      at = end;
    }
  } catch { return null; }
  return out;
}

/** Code that only runs while a mod's author builds the mod: it names things that need not be there. */
function isDataGenerator(c) {
  if (/(^|\/)datagen\//i.test(c.name) || [c.superName, ...c.interfaces].some((s) => s && DATAGEN_SUPER.test(s))) return true;
  return /(^|\/)data\//.test(c.name) && /(Provider|DataGen(erator)?s?)(\$|$)/.test(c.name);
}

// ---- one jar --------------------------------------------------------------------------------------

/**
 * Everything one jar (with the jars inside it) defines and uses: { classes: Map name -> path of nested jars to it,
 * refs: Map class -> Set of members used (empty: only named), adds: Map class -> { members, interfaces } (mixins) }.
 */
function summarise(file, { intermediary = false } = {}) {
  const classes = new Map();
  const parsed = [];
  const walk = (zip, chain) => {
    for (const name of zip.names) {
      if (name.endsWith('.class') && !name.startsWith('META-INF/')) {
        const cls = name.slice(0, -6);
        if (!classes.has(cls)) { classes.set(cls, chain); parsed.push([zip, name]); }
      } else if (name.endsWith('.jar') && chain.length < 4) {
        try { walk(openJar(zip.read(name)), [...chain, name]); } catch { /* a broken nested jar */ }
      }
    }
  };
  try { walk(openJar(file), []); } catch { return { classes: new Map(), refs: new Map(), adds: new Map(), unread: true }; }
  const refs = new Map();
  const adds = new Map();
  const use = (target, member) => {
    if (PLATFORM.test(target) || classes.has(target)) return;
    let set = refs.get(target);
    if (!set) refs.set(target, (set = new Set()));
    if (member) set.add(member);
  };
  for (const [zip, name] of parsed) {
    const c = parseClass(zip.read(name));
    if (!c) continue;
    if (c.mixin) { // applied only when its target is there; what it adds becomes part of the target
      for (const target of c.mixin) {
        if (PLATFORM.test(target)) continue;
        const a = adds.get(target) || { members: new Set(), interfaces: new Set() };
        for (const m of c.members) a.members.add(m);
        for (const i of c.interfaces) a.interfaces.add(i);
        adds.set(target, a);
      }
      continue;
    }
    if (isDataGenerator(c)) continue;
    // The Fabric half of a jar made for two loaders names Minecraft by Fabric's own names, which nothing else loads.
    if (!intermediary && [...c.mentions].some((m) => m.startsWith('net/minecraft/class_'))) continue;
    for (const m of c.mentions) use(m, null);
    for (const [owner, member] of c.memberRefs) use(owner, member);
  }
  return { classes, refs, adds };
}

/** What a lookup needs to know of one class: { superName, interfaces, members: Set }, or null when it can't be read. */
function classInfo(zip, cls) {
  const c = parseClass(zip.read(`${cls}.class`));
  return c ? { superName: c.superName, interfaces: c.interfaces, members: new Set(c.members) } : null;
}

/** classInfo of many classes of one jar, opening it once. wanted: [[class, path of nested jars to it]]. Unreadable ones are left out. */
function readClasses(file, wanted) {
  const out = new Map();
  const zips = new Map(); // path of nested jars -> the opened jar
  for (const [cls, chain] of wanted) {
    try {
      const id = chain.join('!');
      if (!zips.has('')) zips.set('', openJar(file));
      if (!zips.has(id)) zips.set(id, chain.reduce((zip, step) => openJar(zip.read(step)), zips.get('')));
      const info = classInfo(zips.get(id), cls);
      if (info) out.set(cls, info);
    } catch { /* CodeReader.lookUp tries again */ }
  }
  return out;
}

// ---- a whole mods folder --------------------------------------------------------------------------

const plain = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/** A jar's packages, worked out once: { all: Set of "a/b/c" prefixes, named: Map plain last part -> [prefix] }. */
function packagesOf(summary) {
  if (summary.packages) return summary.packages;
  const all = new Set();
  const named = new Map();
  for (const name of summary.classes.keys()) {
    for (let at = name.indexOf('/'); at !== -1; at = name.indexOf('/', at + 1)) {
      const prefix = name.slice(0, at);
      if (all.has(prefix)) continue;
      all.add(prefix);
      const last = plain(prefix.slice(prefix.lastIndexOf('/') + 1));
      const list = named.get(last);
      if (list) list.push(prefix); else named.set(last, [prefix]);
    }
  }
  return (summary.packages = { all, named });
}

const pause = () => new Promise((r) => setImmediate(r));

/** Reads jars once for as long as the reader lives. files: [{ rel, file, jar, size, mtime }]. */
class CodeReader {
  constructor(env) {
    this.env = env;
    this.intermediary = env.loader === 'fabric' || env.loader === 'quilt';
    this.summaries = new Map(); // file, size and date -> summarise(), with `info`: the classes of it that were looked up
    this.jarsRead = 0; // jars opened to summarise them (not the remembered ones)
    this.learned = false; // whether anything was read that codecache.js doesn't have yet
    this.open = new Map(); // the last few jars opened for looking classes up
  }

  async summary(f) {
    const key = `${f.file}|${f.size}|${f.mtime}`;
    let s = this.summaries.get(key);
    if (!s) {
      s = summarise(f.file, { intermediary: this.intermediary });
      s.info = new Map();
      this.summaries.set(key, s);
      this.learned = true;
      if (++this.jarsRead % 5 === 0) await pause(); // the window stays responsive on a first read
    }
    return s;
  }

  lookUp(file, summary, cls) {
    let info = summary.info.get(cls);
    if (info === undefined) {
      info = null;
      try {
        const chain = summary.classes.get(cls);
        const id = [file, ...chain].join('!');
        let zip = this.open.get(id);
        if (!zip) {
          zip = openJar(file);
          for (const step of chain) zip = openJar(zip.read(step));
          this.open.set(id, zip);
          if (this.open.size > 8) this.open.delete(this.open.keys().next().value);
        }
        info = classInfo(zip, cls);
      } catch { /* unreadable: nothing to say */ }
      summary.info.set(cls, info);
      this.learned = true;
    } else if (info && !(info.members instanceof Set)) info.members = new Set(info.members); // remembered as a list
    return info;
  }

  /** The folder as one picture: what is defined where, and what a reference leads to. */
  async world(files) {
    const list = [];
    for (const f of files) list.push({ ...f, summary: await this.summary(f) });
    return new World(this, list);
  }
}

class World {
  constructor(reader, files) {
    this.reader = reader;
    this.files = files;
    this.byRel = new Map(files.map((f) => [f.rel, f]));
    this.where = new Map(); // class -> [file]
    this.adds = new Map();
    for (const f of files) {
      for (const cls of f.summary.classes.keys()) { const at = this.where.get(cls); if (at) at.push(f); else this.where.set(cls, [f]); }
      for (const [target, a] of f.summary.adds) {
        const all = this.adds.get(target) || { members: new Set(), interfaces: new Set() };
        for (const m of a.members) all.members.add(m);
        for (const i of a.interfaces) all.interfaces.add(i);
        this.adds.set(target, all);
      }
    }
    this.roots = null;
  }

  /**
   * The classes broken() is going to look up and that weren't read yet, as Map file -> [[class, chain]], so they can be read a
   * jar at a time. Only an advance: what it misses is looked up when needed. Reading them can uncover more (what they extend).
   */
  unreadLookups(files) {
    const out = new Map();
    const asked = new Set();
    const want = (cls, member) => {
      const f = this.where.get(cls)?.[0];
      if (!f || asked.has(`${cls} ${member}`)) return;
      asked.add(`${cls} ${member}`);
      const { info: known, classes } = f.summary;
      if (!known.has(cls)) {
        const list = out.get(f) || new Map();
        list.set(cls, classes.get(cls));
        out.set(f, list);
        return;
      }
      const info = this.reader.lookUp(f.file, f.summary, cls);
      if (!info || info.members.has(member) || member.startsWith('<')) return;
      for (const up of [info.superName, ...info.interfaces, ...(this.adds.get(cls)?.interfaces || [])]) if (up) want(up, member);
    };
    for (const f of files) for (const [cls, members] of f.summary.refs) for (const member of members) want(cls, member);
    return new Map([...out].map(([f, list]) => [f, [...list]]));
  }

  /** Whether `cls` (or something it extends) has `member`: true, false, or null when it can't be told. */
  has(cls, member, seen = new Set()) {
    if (cls === 'java/lang/Object') return OBJECT_METHODS.has(member.split('(')[0]) && member.includes('(');
    const at = this.where.get(cls);
    if (!at) return null; // the game's, a library's, or not installed
    if (seen.has(cls)) return false;
    seen.add(cls);
    const added = this.adds.get(cls);
    if (added?.members.has(member)) return true;
    let unknown = false;
    for (const f of at) {
      const info = this.reader.lookUp(f.file, f.summary, cls);
      if (!info) return null;
      if (info.members.has(member)) return true;
      if (member.startsWith('<')) continue; // constructors are never inherited
      for (const up of [info.superName, ...info.interfaces, ...(added?.interfaces || [])]) {
        if (!up) continue;
        const found = this.has(up, member, seen);
        if (found) return true;
        if (found === null) unknown = true;
      }
    }
    return unknown ? null : false;
  }

  /** The one mod whose own package a class that is nowhere belongs to (its mod ID is part of the package name), or null. */
  ownerOf(cls) {
    if (!this.roots) {
      this.roots = new Map(); // package named after a mod -> the files that have it
      for (const f of this.files) {
        const named = packagesOf(f.summary).named;
        for (const m of (f.jar && modsFor(f.jar, this.reader.env)) || []) {
          for (const prefix of named.get(plain(m.modId)) || []) {
            const set = this.roots.get(prefix);
            if (set) set.add(f); else this.roots.set(prefix, new Set([f]));
          }
        }
      }
    }
    const parts = cls.split('/');
    for (let d = parts.length - 1; d >= 1; d--) {
      const set = this.roots.get(parts.slice(0, d).join('/'));
      if (!set) continue;
      if (set.size !== 1) return null;
      const [f] = set;
      // One level further must be there too: "dev/emi/trinkets" is not EMI's just because EMI lives under "dev/emi".
      return d + 1 >= parts.length || packagesOf(f.summary).all.has(parts.slice(0, d + 1).join('/')) ? f : null;
    }
    return null;
  }

  /**
   * What `f`'s code calls or reads that isn't there: Map target rel -> [{ cls, member }] (member null: the whole class).
   * Only used members count, not classes that are merely named.
   */
  broken(f) {
    const out = new Map();
    const add = (to, cls, member) => {
      if (to.rel === f.rel) return;
      const list = out.get(to.rel);
      if (list) list.push({ cls, member }); else out.set(to.rel, [{ cls, member }]);
    };
    for (const [cls, members] of f.summary.refs) {
      if (!members.size) continue;
      const at = this.where.get(cls);
      if (!at) { const owner = this.ownerOf(cls); if (owner) add(owner, cls, null); continue; }
      for (const member of members) if (this.has(cls, member) === false) add(at[0], cls, member);
    }
    return out;
  }

  /**
   * What `f` uses that `before` had and this folder hasn't, after files were swapped: [{ cls, member, was }] with `was` the
   * file in `before` that had it. A class counts even when it is only named.
   */
  lost(f, before) {
    const out = [];
    for (const [cls, members] of f.summary.refs) {
      const had = before.where.get(cls);
      if (!had || had.some((x) => x.rel === f.rel)) continue;
      if (!this.where.has(cls)) { out.push({ cls, member: null, was: had[0] }); continue; }
      for (const member of members) if (this.has(cls, member) === false && before.has(cls, member) === true) out.push({ cls, member, was: had[0] });
    }
    return out;
  }

  /** How much `f` wants of the mod in `lib` that it doesn't have: classes under its packages, and used members. */
  lacking(f, lib, before = null) {
    const top = (n) => n.split('/').slice(0, 3).join('/');
    const theirs = new Set([...lib.summary.classes.keys(), ...(before ? before.summary.classes.keys() : [])].map(top));
    let n = 0;
    for (const [cls, members] of f.summary.refs) {
      if (!this.where.has(cls)) { if (before?.summary.classes.has(cls) || theirs.has(top(cls))) n++; continue; }
      if (lib.summary.classes.has(cls)) for (const member of members) if (this.has(cls, member) === false) n++;
    }
    return n;
  }
}

/** "PlayerInventoryProvider.runOnBackpacks", "EMFAnimationEntityContext". */
function symbolName({ cls, member }) {
  const short = cls.slice(cls.lastIndexOf('/') + 1).replace(/\$/g, '.');
  if (!member) return short;
  const name = member.split(/[(:]/)[0];
  return name === '<init>' ? `new ${short}(…)` : `${short}.${name}`;
}

/** The jar's size and date, so a reader notices a file that was rewritten. */
async function stamp(file) { const st = await fsp.stat(file); return { size: st.size, mtime: st.mtimeMs }; }

module.exports = { CodeReader, parseClass, summarise, readClasses, symbolName, stamp };
