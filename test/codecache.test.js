'use strict';
// The code check's memory: after a change only the changed jars are read again, and the answer is the same as a full read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const AdmZip = require('adm-zip');
const { tmpDir, classFile, fabricJar, makeCtx } = require('./helpers');
const { readJar } = require('../src/core/content/modreqs');
const { findBroken, scan, scanInWorker, restore, helperCount } = require('../src/core/content/codecache');
const { CodeReader } = require('../src/core/content/codecheck');
const { DepFix } = require('../src/core/content/depfix');
const { Instances } = require('../src/core/instances');

const API = 'net/ex/bags/Api';
const env = { loader: 'fabric', loaderVersion: '0.20.1', mcVersion: '1.21.1' };
const jar = (id, version, classes, nested = null) => {
  const zip = new AdmZip(fabricJar(id, id, version));
  for (const [name, parts] of Object.entries(classes)) zip.addFile(`${name}.class`, classFile(name, parts));
  if (nested) zip.addFile('META-INF/jars/inner.jar', nested);
  return zip.toBuffer();
};
const bags = (members) => jar('bags', '1.0', { 'net/ex/bags/Base': { members: ['base()V'] }, [API]: { superName: 'net/ex/bags/Base', members } });
const user = (id, ...members) => jar(id, '1.0', { [`net/ex/${id}/Main`]: { uses: members.map((m) => [API, m]) } });

function folder(t, jars) {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mods = path.join(root, 'mods');
  fs.mkdirSync(mods);
  let clock = 1700000000;
  const put = (name, buf) => { fs.writeFileSync(path.join(mods, name), buf); clock += 10; fs.utimesSync(path.join(mods, name), clock, clock); };
  for (const [name, buf] of Object.entries(jars)) put(name, buf);
  const job = (over = {}) => ({
    env, cacheFile: path.join(root, 'cache', 'x.bin'), ...over,
    files: fs.readdirSync(mods).filter((n) => n.endsWith('.jar')).sort().map((n) => { const file = path.join(mods, n); const st = fs.statSync(file); return { rel: `mods/${n}`, file, jar: readJar(file), size: st.size, mtime: st.mtimeMs }; }),
  });
  /** A check with the memory, compared with one that has none. */
  const check = async (over) => {
    const r = await scan(job(over));
    const full = await scan(job({ ...over, cacheFile: path.join(root, 'none', `${Math.random()}.bin`) }));
    assert.deepEqual(r.pairs, full.pairs, 'the same answer as reading everything');
    return { read: r.read, found: r.pairs.map((p) => `${p.from}>${p.to}:${p.symbols.map((s) => s.member).join()}`) };
  };
  return { root, mods, put, job, check };
}

test('only new and changed jars are read again, with the same answer as a full read', async (t) => {
  const s = folder(t, { 'bags.jar': bags(['open()V']), 'one.jar': user('one', 'open()V', 'base()V'), 'two.jar': user('two', 'gone()V') });
  assert.deepEqual(await s.check(), { read: 3, found: ['mods/two.jar>mods/bags.jar:gone()V'] });
  assert.deepEqual(await s.check(), { read: 0, found: ['mods/two.jar>mods/bags.jar:gone()V'] });
  s.put('three.jar', user('three', 'base()V', 'other()V'));
  assert.deepEqual(await s.check(), { read: 1, found: ['mods/three.jar>mods/bags.jar:other()V', 'mods/two.jar>mods/bags.jar:gone()V'] });
  s.put('bags.jar', bags(['gone()V', 'other()V'])); // the library changes: what the others call is looked up in the new one
  assert.deepEqual(await s.check(), { read: 1, found: ['mods/one.jar>mods/bags.jar:open()V'] });
  fs.rmSync(path.join(s.mods, 'one.jar'));
  assert.deepEqual(await s.check(), { read: 0, found: [] });
});

test('mixins and jars inside jars are remembered too', async (t) => {
  const inner = jar('inner', '1.0', { 'net/ex/inner/Lib': { members: ['there()V'] } });
  const s = folder(t, {
    'bags.jar': jar('bags', '1.0', { [API]: {} }, inner),
    'mixer.jar': jar('mixer', '1.0', { 'net/ex/mixer/mixin/ApiMixin': { mixin: [API], members: ['added()V'] } }),
    'user.jar': jar('user', '1.0', { 'net/ex/user/Main': { uses: [[API, 'added()V'], ['net/ex/inner/Lib', 'there()V'], ['net/ex/inner/Lib', 'missing()V']] } }),
  });
  const found = ['mods/user.jar>mods/bags.jar:missing()V'];
  assert.deepEqual(await s.check(), { read: 3, found });
  assert.deepEqual(await s.check(), { read: 0, found });
});

test('a mod that is switched off and on again is not read again', async (t) => {
  const s = folder(t, { 'bags.jar': bags([]), 'one.jar': user('one', 'gone()V') });
  const one = path.join(s.mods, 'one.jar');
  await s.check();
  fs.renameSync(one, `${one}.disabled`);
  s.put('two.jar', user('two', 'gone()V')); // the memory is saved while one.jar is off
  assert.deepEqual(await s.check(), { read: 1, found: ['mods/two.jar>mods/bags.jar:gone()V'] });
  fs.renameSync(`${one}.disabled`, one);
  assert.deepEqual(await s.check(), { read: 0, found: ['mods/one.jar>mods/bags.jar:gone()V', 'mods/two.jar>mods/bags.jar:gone()V'] });
});

test('a damaged memory, or one made for the other kind of loader, is ignored', async (t) => {
  const s = folder(t, { 'bags.jar': bags([]), 'one.jar': user('one', 'gone()V') });
  const { cacheFile } = s.job();
  await s.check();
  const good = fs.readFileSync(cacheFile);
  const flipped = Buffer.from(good); flipped[flipped.length >> 1] ^= 0xff;
  for (const bad of [Buffer.from('nonsense'), good.subarray(0, good.length - 20), flipped, Buffer.alloc(0)]) {
    fs.writeFileSync(cacheFile, bad);
    assert.equal((await s.check()).read, 2);
  }
  const reader = new CodeReader({ ...env, loader: 'neoforge' });
  await restore(reader, cacheFile, s.job().files);
  assert.equal(reader.summaries.size, 0);
});

test('a jar that could not be read is tried again next time', async (t) => {
  const s = folder(t, { 'bags.jar': bags([]), 'bad.jar': Buffer.from('not a jar') });
  assert.equal((await s.check()).read, 2);
  assert.equal((await s.check()).read, 1);
});

test('a big folder is checked in a worker thread, and still checked when the thread fails', async (t) => {
  const s = folder(t, { 'bags.jar': bags([]), 'one.jar': user('one', 'gone()V') });
  const here = await scan(s.job());
  fs.rmSync(s.job().cacheFile);
  assert.deepEqual(await scanInWorker(s.job()), here);
  assert.ok(fs.existsSync(s.job().cacheFile), 'the thread saves what it read');
  t.mock.method(console, 'error', () => {});
  const broken = s.job();
  broken.env = { ...env, notCloneable: () => {} }; // can't be sent to a thread
  assert.deepEqual(await findBroken(broken, { workerFrom: 1 }), here.pairs);
  assert.equal(console.error.mock.callCount(), 1);
});

/** Inherited, mixed in, nested and missing members, over several mods. */
const mixedFolder = () => ({
  'bags.jar': jar('bags', '1.0', {
    'net/ex/bags/Root': { members: ['root()V'] }, 'net/ex/bags/Base': { superName: 'net/ex/bags/Root', interfaces: ['net/ex/bags/Face'], members: ['base()V'] },
    'net/ex/bags/Face': { members: ['face()V'] }, [API]: { superName: 'net/ex/bags/Base', members: ['open()V'] },
  }, jar('inner', '1.0', { 'net/ex/inner/Lib': { members: ['there()V'] } })),
  'mixer.jar': jar('mixer', '1.0', { 'net/ex/mixer/mixin/ApiMixin': { mixin: [API], members: ['added()V'] } }),
  'fine.jar': user('fine', 'open()V', 'base()V', 'root()V', 'face()V', 'added()V'),
  'wrong.jar': jar('wrong', '1.0', { 'net/ex/wrong/Main': { uses: [[API, 'gone()V'], ['net/ex/inner/Lib', 'there()V'], ['net/ex/inner/Lib', 'missing()V']] } }),
  'bad.jar': Buffer.from('not a jar'),
});

test('helper threads give the same answer and the same memory as reading alone', async (t) => {
  const s = folder(t, mixedFolder());
  const found = ['mods/wrong.jar>mods/bags.jar:gone()V,missing()V'];
  assert.deepEqual(await s.check({ helpers: 3, helpersFrom: 1 }), { read: 5, found });
  assert.deepEqual(await s.check(), { read: 1, found }, 'only the unreadable jar is tried again');
});

test('a helper thread that dies does not change the answer', async (t) => {
  const s = folder(t, mixedFolder());
  const alone = await scan(s.job());
  fs.rmSync(s.job().cacheFile);
  const errors = t.mock.method(console, 'error', () => {});
  t.mock.method(Worker.prototype, 'postMessage', function die() { this.terminate(); });
  assert.deepEqual((await scan(s.job({ helpers: 2, helpersFrom: 1 }))).pairs, alone.pairs);
  assert.ok(errors.mock.callCount() >= 1);
});

test('helper threads: half of the processor at most, and never more than six', () => {
  assert.deepEqual([1, 2, 4, 8, 12, 16, 64].map((n) => helperCount(n)), [0, 1, 2, 4, 6, 6, 6]);
});

test('the check before Play fills the memory, and deleting the instance removes it', async (t) => {
  const ctx = await makeCtx();
  t.after(() => fs.rmSync(ctx.root, { recursive: true, force: true }));
  const instances = new Instances(ctx);
  const inst = await instances.create({ name: 'Memory', mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.20.1' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  fs.writeFileSync(path.join(mods, 'bags.jar'), bags([]));
  fs.writeFileSync(path.join(mods, 'one.jar'), user('one', 'gone()V'));
  const fix = new DepFix(ctx, instances, null, null, null);
  assert.equal((await fix.check(inst.id)).risks.length, 1);
  assert.ok(fs.existsSync(fix.jarsFile(inst.id)));
  await fix.dropCaches(inst.id);
  assert.deepEqual(['modreqs', 'codecheck', 'codejars'].flatMap((d) => fs.readdirSync(path.join(ctx.paths.cache, d))), []);
});
