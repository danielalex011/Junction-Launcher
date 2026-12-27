'use strict';
// Remembers what the code check (codecheck.js) read from each jar, so that after a change only the new or changed jars are
// read again, and runs the check of a big mods folder in a worker thread, so the window never waits for it. When many jars
// are new (the first check of an instance), that thread shares the reading out over a few helper threads.
// One file per instance (cache/codejars/<id>.bin, compressed JSON with a checksum). Losing it costs time, never a wrong answer: a jar counts
// as known only while its name, size and date are the same, and an unreadable cache is ignored.
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { Worker, threadId } = require('worker_threads');
const { CodeReader, summarise, readClasses, stamp } = require('./codecheck');
const { modsFor } = require('./modreqs');
const { ensureDir } = require('../util');

const deflate = promisify(zlib.deflate);
const inflate = promisify(zlib.inflate);

const FORMAT = 1; // raise it when codecheck.js reads anything else from a class or a jar: everything is then read once more
const WORKER_FROM = 40; // mods; a smaller folder is read faster than a thread starts

const MAX_HELPERS = 6;
const HELPERS_FROM = 40; // jars to read; fewer are read faster than the helpers start
const WORKER_FILE = path.join(__dirname, 'codeworker.js');

/** Half of the processor's threads, so the computer stays usable, and no more than still helps. */
const helperCount = (threads = os.availableParallelism()) => Math.min(MAX_HELPERS, Math.floor(threads / 2));

const keyOf = (f) => `${f.file}|${f.size}|${f.mtime}`; // CodeReader.summary's key

// ---- one jar as plain JSON (lists, never objects keyed by names from a mod) ------------------------

// Looked-up classes. One that couldn't be read is left out: it is tried again next time.
const packInfo = (info) => [...info].filter(([, i]) => i).map(([cls, i]) => [cls, i.superName, i.interfaces, [...i.members]]);
const unpackInfo = (list) => new Map(list.map(([cls, superName, interfaces, members]) => [cls, { superName, interfaces, members }]));

function pack(s) {
  return {
    classes: [...s.classes].map(([cls, chain]) => (chain.length ? [cls, chain] : cls)),
    refs: [...s.refs].map(([cls, members]) => [cls, ...members]),
    adds: [...s.adds].map(([cls, a]) => [cls, [...a.members], [...a.interfaces]]),
    info: packInfo(s.info),
  };
}

function unpack(j) {
  const direct = [];
  return {
    classes: new Map(j.classes.map((c) => (typeof c === 'string' ? [c, direct] : c))),
    refs: new Map(j.refs.map(([cls, ...members]) => [cls, new Set(members)])),
    adds: new Map(j.adds.map(([cls, members, interfaces]) => [cls, { members: new Set(members), interfaces: new Set(interfaces) }])),
    info: unpackInfo(j.info),
  };
}

// ---- the file -------------------------------------------------------------------------------------

/** Gives the reader what is remembered about `files`. Returns the remembered jars that are not among them. */
async function restore(reader, cacheFile, files) {
  let saved;
  try { saved = JSON.parse(await inflate(await fsp.readFile(cacheFile))); } catch { return []; }
  if (saved?.format !== FORMAT || saved.intermediary !== reader.intermediary || !Array.isArray(saved.jars)) return [];
  const byRel = new Map(files.map((f) => [f.rel, f]));
  const others = [];
  for (const jar of saved.jars) {
    const f = byRel.get(jar.rel);
    if (!f) { others.push(jar); continue; }
    if (f.size !== jar.size || f.mtime !== jar.mtime) continue;
    try { reader.summaries.set(keyOf(f), unpack(jar.code)); } catch { /* damaged: read again */ }
  }
  return others;
}

/** Whether a remembered jar is only switched off: it is kept, so switching it on again (Find the culprit does that a lot) is quick. */
async function switchedOff(jar, files) {
  if (!files.length) return false;
  const now = await stamp(path.join(path.dirname(files[0].file), `${path.basename(jar.rel)}.disabled`)).catch(() => null);
  return Boolean(now) && now.size === jar.size && now.mtime === jar.mtime;
}

async function save(reader, cacheFile, files, others) {
  const jars = [];
  for (const f of files) {
    const s = reader.summaries.get(keyOf(f));
    if (s && !s.unread) jars.push({ rel: f.rel, size: f.size, mtime: f.mtime, code: pack(s) }); // a locked file is read again next time
  }
  for (const jar of others) if (await switchedOff(jar, files)) jars.push(jar);
  const data = await deflate(JSON.stringify({ format: FORMAT, intermediary: reader.intermediary, jars }), { level: 1 });
  await ensureDir(path.dirname(cacheFile));
  const tmp = `${cacheFile}.${process.pid}.${threadId}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, cacheFile);
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
}

// ---- reading with helpers ----------------------------------------------------------------------------

/** What a helper thread does with one job; the answer goes back as text, which is quicker to hand over than the objects. */
function helperJob({ file, intermediary, classes }) {
  if (classes) return JSON.stringify(packInfo(readClasses(file, classes)));
  const s = summarise(file, { intermediary });
  return s.unread ? null : JSON.stringify(pack({ ...s, info: new Map() }));
}

/** A few helper threads that share out a list of jobs. Everything fails when one of them does. */
function startHelpers(count) {
  let fail;
  const failed = new Promise((_, reject) => { fail = reject; });
  failed.catch(() => {}); // it is noticed by whoever waits for an answer
  const workers = Array.from({ length: count }, () => new Worker(WORKER_FILE, { workerData: { helper: true } }));
  for (const w of workers) { w.on('error', fail); w.on('exit', () => fail(new Error('A helper thread stopped'))); }
  return {
    async run(jobs) {
      const out = new Array(jobs.length);
      let next = 0;
      await Promise.all(workers.map(async (w) => {
        while (next < jobs.length) {
          const i = next++;
          const answer = new Promise((resolve) => { w.once('message', resolve); });
          w.postMessage(jobs[i]);
          out[i] = await Promise.race([answer, failed]);
        }
      }));
      return out;
    },
    stop: () => Promise.all(workers.map((w) => w.terminate())),
  };
}

/** Reads the jars the reader doesn't know yet, the biggest first so no helper is left with one at the end. */
async function readAll(reader, files, helpers) {
  const fresh = files.filter((f) => !reader.summaries.has(keyOf(f))).sort((a, b) => b.size - a.size);
  const answers = await helpers.run(fresh.map((f) => ({ file: f.file, intermediary: reader.intermediary })));
  answers.forEach((text, i) => {
    if (!text) return; // unreadable: the reader tries once more itself
    reader.summaries.set(keyOf(fresh[i]), unpack(JSON.parse(text)));
    reader.jarsRead++;
    reader.learned = true;
  });
}

/** Reads the classes the check is going to look up, each jar once per round; a round can uncover the classes those extend. */
async function readLookups(world, files, helpers) {
  for (let round = 0; round < 20; round++) {
    const jobs = [...world.unreadLookups(files)].filter(([f]) => !f.summary.unread);
    if (!jobs.length) return;
    const answers = await helpers.run(jobs.map(([f, classes]) => ({ file: f.file, classes })));
    let found = 0;
    answers.forEach((text, i) => { for (const [cls, info] of unpackInfo(JSON.parse(text))) { jobs[i][0].summary.info.set(cls, info); found++; } });
    if (!found) return; // only unreadable ones are left
    world.reader.learned = true;
  }
}

// ---- the check ------------------------------------------------------------------------------------

/**
 * What the mods in `files` use of each other that isn't there: { pairs: [{ from, to, symbols }], read: jars that had to be read }.
 * helpers: how many helper threads read along when many jars are new (0: none).
 */
async function scan({ files, env, cacheFile, helpers = 0, helpersFrom = HELPERS_FROM }) {
  const reader = new CodeReader(env);
  const others = await restore(reader, cacheFile, files);
  const crew = helpers > 1 && files.filter((f) => !reader.summaries.has(keyOf(f))).length >= helpersFrom ? startHelpers(helpers) : null;
  const readAhead = async (fn) => { if (crew) await fn().catch((e) => console.error(`Code check: ${e.message}. Reading the rest one by one.`)); };
  let world;
  let users;
  try {
    await readAhead(() => readAll(reader, files, crew));
    world = await reader.world(files); // reads what is still missing
    users = world.files.filter((f) => f.jar && modsFor(f.jar, env));
    await readAhead(() => readLookups(world, users, crew));
  } finally { await crew?.stop(); }
  const pairs = [];
  let n = 0;
  for (const f of users) {
    if (++n % 40 === 0) await new Promise((r) => setImmediate(r));
    for (const [to, symbols] of world.broken(f)) pairs.push({ from: f.rel, to, symbols });
  }
  if (reader.learned) await save(reader, cacheFile, files, others).catch(() => {}); // only a slower next check
  return { pairs, read: reader.jarsRead };
}

function scanInWorker(job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_FILE, { workerData: { helpers: helperCount(), ...job } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`The code check stopped (${code})`))); // no effect after a message
  });
}

/** scan(), in a worker thread for a big folder. If the thread fails, the check still runs here. */
async function findBroken(job, { workerFrom = WORKER_FROM } = {}) {
  if (job.files.length >= workerFrom) {
    try { return (await scanInWorker(job)).pairs; } catch (e) { console.error(`Code check: ${e.message}. Reading the mods without a thread.`); }
  }
  return (await scan(job)).pairs;
}

module.exports = { findBroken, scan, scanInWorker, restore, helperJob, helperCount };
