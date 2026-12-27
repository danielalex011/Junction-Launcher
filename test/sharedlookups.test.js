'use strict';
// Checking all instances for updates asks the sites about each mod and pack once, and finds what separate checks find.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeCtx, sha1, fabricJar } = require('./helpers');
const { Instances } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { Modpacks } = require('../src/core/content/modpacks');
const { PackLink } = require('../src/core/content/packlink');
const { SharedLookups } = require('../src/core/content/sharedlookups');
const { Home } = require('../src/core/home');

const API = 'https://api.modrinth.com/v2';
const MODS = ['alpha', 'beta', 'gamma', 'gone'];
const jars = Object.fromEntries(MODS.map((m) => [m, fabricJar(m)]));
const hashOf = (m) => sha1(jars[m]);
const modOf = (hash) => MODS.find((m) => hashOf(m) === hash);
const mrVersion = (m, id, number, hash, mc) => ({
  id, project_id: m.toUpperCase(), name: number, version_number: number, game_versions: [mc], loaders: ['fabric'], version_type: 'release', date_published: `2026-0${number[0]}-01T00:00:00Z`, changelog: 'long',
  files: [{ url: `https://cdn.modrinth.com/${id}.jar`, filename: `${id}.jar`, hashes: { sha1: hash }, size: 1, primary: true }], dependencies: [],
});

/**
 * A Modrinth with every mod in version 1 and a version 2 of alpha (every Minecraft version) and beta (only 1.21.1), a pack with two
 * versions, and a CurseForge with one mod. `gone` was taken down. state.fail(url, body) -> true makes a request fail.
 */
async function setup(state = {}) {
  const guard = (fn) => (url, body) => (state.fail?.(url, body) ? { status: 400, body: 'bad request' } : { json: fn(url, body) });
  const ids = (url) => JSON.parse(decodeURIComponent(/ids=([^&]+)/.exec(url)[1]));
  const ctx = await makeCtx([
    ['POST', `${API}/version_files/update`, guard((_u, b) => Object.fromEntries(b.hashes.filter((x) => modOf(x) === 'alpha' || (modOf(x) === 'beta' && b.game_versions[0] === '1.21.1'))
      .map((x) => [x, mrVersion(modOf(x), `${modOf(x)}-2`, '2.0', 'new', b.game_versions[0])])))],
    ['POST', `${API}/version_files`, guard((_u, b) => Object.fromEntries(b.hashes.filter((x) => modOf(x) && modOf(x) !== 'gone').map((x) => [x, mrVersion(modOf(x), `${modOf(x)}-1`, '1.0', x, '1.21.1')])))],
    ['GET', /\/v2\/versions\?ids=/, guard((url) => ids(url).filter((id) => id !== 'gone-1').map((id) => mrVersion(id.split('-')[0], id, '1.0', 'x', '1.21.1')))],
    ['GET', /\/v2\/projects\?ids=/, guard((url) => ids(url).map((id) => ({ id, slug: id, title: id, project_type: 'mod' })))],
    ['GET', /\/project\/PACK\/version/, guard(() => [mrVersion('pack', 'pack-2', '2.0', 'p2', '1.21.1'), mrVersion('pack', 'pack-1', '1.0', 'p1', '1.21.1')])],
    ['POST', /\/v1\/mods$/, guard((_u, b) => ({ data: b.modIds.map((id) => ({ id, name: 'Cf', slug: 'cf', links: {}, latestFilesIndexes: [{ gameVersion: '1.21.1', fileId: 20, modLoader: 4, releaseType: 1 }] })) }))],
    ['POST', /\/v1\/mods\/files$/, guard((_u, b) => ({ data: b.fileIds.map((id) => ({ id, modId: 7, displayName: `cf ${id}`, fileName: `cf-${id}.jar`, gameVersions: ['1.21.1', 'Fabric'], releaseType: 1, fileDate: '2026-01-01T00:00:00Z', hashes: [] })) }))],
  ], { cfKey: 'test-key' });
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const packs = new PackLink(ctx, instances, content, new Modpacks(ctx, instances, content, sources), sources);
  packs.needsLabels = async () => false;
  /** mods: { name: extra content.json fields } */
  const add = async (name, mcVersion, mods, pack = null) => {
    const inst = await instances.create({ name, mcVersion, loader: { type: 'fabric', version: '0.20.1' }, pack });
    for (const m of Object.keys(mods)) fs.writeFileSync(path.join(instances.gameDir(inst.id), 'mods', `${m}.jar`), jars[m] || fabricJar(m));
    await instances.listContent(inst.id, 'mod');
    await instances.withIndex(inst.id, (idx) => { for (const [m, extra] of Object.entries(mods)) Object.assign(idx.files[`mods/${m}.jar`], { source: 'modrinth', projectId: m.toUpperCase(), versionId: `${m}-1`, title: m, versionName: '1.0', ...extra }); });
    return inst.id;
  };
  const cf = { source: 'curseforge', projectId: 7, versionId: 10 };
  const packRef = { source: 'modrinth', projectId: 'PACK', versionId: 'pack-1', name: 'Pack' };
  const list = [
    await add('One', '1.21.1', { alpha: {}, beta: {}, gone: {}, cfmod: cf }),
    await add('Two', '1.21.1', { alpha: {}, beta: { pinned: true }, cfmod: cf }),
    await add('Older', '1.20.1', { alpha: {}, beta: {} }),
    await add('Packed', '1.21.1', { gamma: { fromPack: true }, alpha: {} }, packRef),
    await add('Packed too', '1.21.1', { gamma: { fromPack: true }, beta: {} }, packRef),
  ];
  const home = new Home(ctx, instances, content, sources, packs);
  await home.read().then((c) => { c.popular = { checkedAt: Date.now(), hits: [{}] }; fs.mkdirSync(path.dirname(home.file), { recursive: true }); fs.writeFileSync(home.file, JSON.stringify(c)); });
  const flags = async () => (await Promise.all(list.map((id) => content.removedFiles(id)))).map((l) => l.map((f) => [f.title, f.platform]));
  const requests = () => ctx.requestLog.map((r) => `${r.method} ${r.url.replace(/^https:\/\/[^/]+/, '').replace(/\?.*/, '')}`);
  return { ctx, home, content, packs, sources, instances, list, flags, requests };
}
const seen = (ups) => ups.map((u) => u.error || `${u.title} ${u.current}>${u.next} ${u.version.id}`).sort();

test('all instances: the same updates, pack updates and take-downs as checking them one by one, with each question asked once', async () => {
  const s = await setup();
  const alone = {};
  for (const id of s.list) alone[id] = [seen(await s.content.checkUpdates(id)), (await s.packs.checkUpdate(id))?.versionId || null];
  assert.deepEqual(alone.one[0], ['alpha 1.0.0>2.0 alpha-2', 'beta 1.0.0>2.0 beta-2', 'cfmod 1.0.0>cf 20 20'].sort());
  assert.deepEqual([alone.older[0], alone.packed[1]], [['alpha 1.0.0>2.0 alpha-2'], 'pack-2'], 'beta 2 is not for 1.20.1');
  const flags = await s.flags();
  assert.deepEqual(flags[0], [['gone', 'Modrinth']]);
  const before = s.ctx.requestLog.length;

  const shared = new SharedLookups(s.sources);
  await shared.prepare(s.instances, await s.instances.list());
  for (const id of s.list) assert.deepEqual([seen(await s.content.checkUpdates(id, shared)), (await s.packs.checkUpdate(id, shared))?.versionId || null], alone[id], id);
  assert.deepEqual(await s.flags(), flags);
  const asked = s.requests().slice(before);
  assert.deepEqual([...asked].sort(), [
    'GET /v2/project/PACK/version', 'GET /v2/projects', 'GET /v2/versions', 'POST /v1/mods', 'POST /v1/mods/files', 'POST /v1/mods/files', // the installed files, then the newer one
    'POST /v2/version_files', 'POST /v2/version_files/update', 'POST /v2/version_files/update', // one per Minecraft version
  ]);
  assert.ok(asked.length < before / 2);
});

test('Home counts updates through the shared lookups, and asks again at the next check', async () => {
  const s = await setup();
  await s.home.refresh({ force: true }).catch(() => {});
  const counts = async () => Object.fromEntries((await s.home.state()).updates.map((u) => [u.name, [u.count, u.pack?.versionId || null]]));
  const want = { One: [3, null], Two: [2, null], Older: [1, null], Packed: [1, 'pack-2'], 'Packed too': [1, 'pack-2'] };
  assert.deepEqual(await counts(), want);
  const packCalls = () => s.requests().filter((r) => r.includes('/project/PACK/version')).length;
  assert.equal(packCalls(), 1);
  await s.home.refresh({ force: true });
  assert.deepEqual([packCalls(), await counts()], [2, want], 'nothing is kept between two checks');
});

test('an ID the site chokes on, or a failed request, only affects the instance that has it, and flags nothing', async () => {
  const state = { fail: (url, body) => url.includes('alpha-1') && url.includes('gone-1') && !body }; // the batch with everything in it, and One's own
  const s = await setup(state);
  const shared = new SharedLookups(s.sources);
  await shared.prepare(s.instances, await s.instances.list());
  for (const id of s.list) await s.content.checkUpdates(id, shared);
  assert.deepEqual((await s.flags()).flat(), [], 'no answer about "gone": no flag');
  assert.deepEqual(seen(await s.content.checkUpdates('two', shared)), ['alpha 1.0.0>2.0 alpha-2', 'cfmod 1.0.0>cf 20 20']);

  state.fail = (url) => url.includes('version_files'); // Modrinth is down for updates
  const down = new SharedLookups(s.sources);
  await down.prepare(s.instances, await s.instances.list());
  const ups = await s.content.checkUpdates('two', down);
  assert.deepEqual([ups.filter((u) => u.error).length, seen(ups.filter((u) => !u.error))], [1, ['cfmod 1.0.0>cf 20 20']]);
  state.fail = null;
  assert.equal((await s.content.checkUpdates('two', down)).length, 2, 'a failure is not remembered');
});
