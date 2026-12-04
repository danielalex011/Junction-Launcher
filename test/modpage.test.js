'use strict';
// Clicking a mod in the Content list: known project, hash lookup on Modrinth and CurseForge, saved answers, batching.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeCtx, sha1, fabricJar } = require('./helpers');
const { Instances } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { curseFingerprint } = require('../src/core/sources/fingerprint');

const API = 'https://api.modrinth.com/v2';
const CF = 'https://api.curseforge.com';

/** A fake Modrinth + CurseForge. `mr`: jars Modrinth hosts; `cf`: jars CurseForge hosts (cfSha overrides the SHA-1 it lists). */
function sites({ mr = [], cf = [], cfSha = {} } = {}) {
  const mrBySha = new Map(mr.map((j, i) => [sha1(j.buf), { j, i }]));
  const cfByFp = new Map(cf.map((j, i) => [curseFingerprint(j.buf), { j, i }]));
  return [
    ['POST', `${API}/version_files`, (_u, b) => ({ json: Object.fromEntries(b.hashes.filter((h) => mrBySha.has(h)).map((h) => {
      const { j } = mrBySha.get(h);
      return [h, { id: `v-${j.id}`, project_id: `MR-${j.id}`, version_number: '1.0.0', game_versions: ['1.21.1'], loaders: ['fabric'], files: [{ url: `https://cdn.modrinth.com/${j.id}.jar`, filename: `${j.id}.jar`, hashes: { sha1: h }, primary: true, size: j.buf.length }] }];
    })) })],
    ['GET', /api\.modrinth\.com\/v2\/projects\?ids=/, (url) => {
      const ids = JSON.parse(decodeURIComponent(url.split('ids=')[1]));
      return { json: ids.map((id) => ({ id, slug: id.slice(3).toLowerCase(), title: `${id.slice(3)} (Modrinth)`, project_type: 'mod', icon_url: null })) };
    }],
    ['POST', `${CF}/v1/fingerprints/432`, (_u, b) => ({ json: { data: { exactMatches: b.fingerprints.filter((f) => cfByFp.has(f)).map((f) => {
      const { j, i } = cfByFp.get(f);
      return { id: 900 + i, file: { id: 7000 + i, modId: 900 + i, displayName: `${j.id} 1.0.0`, fileName: `${j.id}.jar`, downloadUrl: null, fileFingerprint: f, hashes: [{ algo: 1, value: cfSha[j.id] || sha1(j.buf) }], gameVersions: ['1.21.1', 'Fabric'] } };
    }) } } })],
    ['POST', `${CF}/v1/mods`, (_u, b) => ({ json: { data: b.modIds.map((id) => ({ id, slug: `cf-${id}`, name: `Mod ${id} (CurseForge)`, classId: 6, links: { websiteUrl: `https://www.curseforge.com/minecraft/mc-mods/cf-${id}` }, latestFilesIndexes: [] })) } })],
  ];
}

const jar = (id) => ({ id, buf: fabricJar(id, `${id} mod`, '1.0.0') });

async function setup(api, files, { cfKey = 'secret-key' } = {}) {
  const ctx = await makeCtx(sites(api), { cfKey });
  const instances = new Instances(ctx);
  const content = new ContentManager(ctx, instances, createSources(ctx));
  const inst = await instances.create({ name: 'Test', mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.16.10' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  fs.mkdirSync(mods, { recursive: true });
  for (const j of files) fs.writeFileSync(path.join(mods, `${j.id}.jar`), j.buf);
  await instances.listContent(inst.id, 'mod');
  return { ctx, instances, content, id: inst.id };
}

const lookups = (ctx, from = 0) => ctx.requestLog.slice(from).filter((r) => /version_files|fingerprints/.test(r.url));

test('mod page: a file with a known project opens without asking either site', async () => {
  const a = jar('alpha');
  const { ctx, instances, content, id } = await setup({ mr: [a] }, [a]);
  await instances.withIndex(id, (idx) => { Object.assign(idx.files['mods/alpha.jar'], { source: 'curseforge', projectId: 321, title: 'Alpha', projectUrl: 'https://www.curseforge.com/minecraft/mc-mods/alpha', slug: 'alpha' }); });
  const before = ctx.requestLog.length;
  const r = await content.findPage(id, 'mods/alpha.jar');
  assert.equal(r.status, 'known');
  assert.deepEqual(r.matches.map((m) => [m.source, m.id, m.url]), [['curseforge', 321, 'https://www.curseforge.com/minecraft/mc-mods/alpha']]);
  assert.deepEqual(lookups(ctx, before), [], 'no hash lookup for a known file');
});

test('mod page: found on one site, saved so the next click is instant, and the layer stays the same', async () => {
  const a = jar('alpha');
  const { ctx, instances, content, id } = await setup({ mr: [a] }, [a]);
  await instances.withIndex(id, (idx) => { idx.files['mods/alpha.jar'].fromPack = true; idx.files['mods/alpha.jar'].source = 'pack'; });
  const r = await content.findPage(id, 'mods/alpha.jar');
  assert.equal(r.status, 'found');
  assert.deepEqual(r.matches.map((m) => [m.source, m.id, m.slug]), [['modrinth', 'MR-alpha', 'alpha']]);
  assert.deepEqual(r.unchecked, []);

  const e = (await instances.readIndex(id)).files['mods/alpha.jar'];
  assert.equal(e.source, 'modrinth', 'updates can use it now');
  assert.equal(e.projectId, 'MR-alpha');
  assert.equal(e.versionId, 'v-alpha');
  assert.equal(e.fromPack, true, 'still in the pack layer');
  assert.equal(e.lookup.curseforge, null, 'CurseForge was asked too, and said no');
  const item = (await instances.listContent(id, 'mod')).find((i) => i.file === 'mods/alpha.jar');
  assert.equal(item.fromPack, true);
  assert.deepEqual(item.pageAlts.map((m) => m.source), ['modrinth']);

  const before = ctx.requestLog.length;
  const again = await content.findPage(id, 'mods/alpha.jar');
  assert.deepEqual(again.matches.map((m) => m.id), ['MR-alpha']);
  assert.deepEqual(lookups(ctx, before), [], 'answered from the saved lookup');
});

test('mod page: found on both sites lists both, CurseForge first-class too', async () => {
  const a = jar('alpha');
  const { ctx, instances, content, id } = await setup({ mr: [a], cf: [a] }, [a]);
  const r = await content.findPage(id, 'mods/alpha.jar');
  assert.equal(r.status, 'both');
  assert.deepEqual(r.matches.map((m) => [m.source, m.id]), [['modrinth', 'MR-alpha'], ['curseforge', 900]]);
  assert.equal(r.matches[1].url, 'https://www.curseforge.com/minecraft/mc-mods/cf-900');
  const e = (await instances.readIndex(id)).files['mods/alpha.jar'];
  assert.equal(e.source, 'modrinth');
  assert.equal(e.fromPack, undefined, 'an added mod stays an added mod');
  const before = ctx.requestLog.length;
  assert.equal((await content.findPage(id, 'mods/alpha.jar')).status, 'both');
  assert.deepEqual(lookups(ctx, before), []);
  // The key went only to CurseForge.
  for (const req of ctx.requestLog) {
    const key = req.headers['x-api-key'];
    if (key) assert.match(req.url, /^https:\/\/api\.curseforge\.com\//);
  }
});

test('mod page: only on CurseForge with downloads turned off still opens the page (nothing is downloaded)', async () => {
  const a = jar('alpha');
  const { ctx, instances, content, id } = await setup({ cf: [a] }, [a]);
  const r = await content.findPage(id, 'mods/alpha.jar');
  assert.equal(r.status, 'found');
  assert.deepEqual(r.matches.map((m) => m.source), ['curseforge']);
  const e = (await instances.readIndex(id)).files['mods/alpha.jar'];
  assert.equal(e.source, 'curseforge');
  assert.equal(e.fileUrl, null, 'downloadUrl: null is kept as no URL');
  assert.ok(!ctx.requestLog.some((x) => /forgecdn/.test(x.url)));
});

test('mod page: a fingerprint match with a different SHA-1 is not the same file', async () => {
  const a = jar('alpha');
  const { content, id } = await setup({ cf: [a], cfSha: { alpha: 'f'.repeat(40) } }, [a]);
  const r = await content.findPage(id, 'mods/alpha.jar');
  assert.equal(r.status, 'none');
});

test('mod page: found on neither says so, gives the name for Browse, and remembers it', async () => {
  const a = jar('alpha');
  const { ctx, content, id } = await setup({}, [a]);
  const r = await content.findPage(id, 'mods/alpha.jar');
  assert.equal(r.status, 'none');
  assert.deepEqual(r.matches, []);
  assert.equal(r.name, 'alpha mod', 'the name from the jar, for "Search Browse for…"');
  assert.equal(r.type, 'mod');
  assert.deepEqual(r.unchecked, []);
  const before = ctx.requestLog.length;
  assert.equal((await content.findPage(id, 'mods/alpha.jar')).status, 'none');
  assert.deepEqual(lookups(ctx, before), []);
});

test('mod page: a site that is down is not remembered as "not there"', async () => {
  const a = jar('alpha');
  const { ctx, content, id } = await setup({}, [a]);
  const routes = ctx.requestLog; // keep the log; break Modrinth for one call
  const http = ctx.http;
  const orig = http.json.bind(http);
  http.json = async (url, opts) => { if (url.includes('version_files')) throw Object.assign(new Error('offline'), { code: 'ENOTFOUND' }); return orig(url, opts); };
  const r = await content.findPage(id, 'mods/alpha.jar');
  assert.equal(r.status, 'none');
  assert.deepEqual(r.unchecked, ['Modrinth']);
  http.json = orig;
  const before = routes.length;
  await content.findPage(id, 'mods/alpha.jar');
  assert.equal(lookups(ctx, before).filter((x) => x.url.includes('version_files')).length, 1, 'asked again');
});

test('mod page: without a CurseForge key only Modrinth is asked', async () => {
  const a = jar('alpha');
  const { ctx, content, id } = await setup({ cf: [a] }, [a], { cfKey: '' });
  const r = await content.findPage(id, 'mods/alpha.jar');
  assert.equal(r.status, 'none');
  assert.equal(r.cfReady, false);
  assert.ok(!ctx.requestLog.some((x) => x.url.startsWith(CF)));
});

test('mod page: one click looks up every unknown file in one request per site', async () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'f'].map(jar);
  const { ctx, instances, content, id } = await setup({ mr: [files[1], files[2]], cf: [files[3]] }, files);
  const before = ctx.requestLog.length;
  await content.findPage(id, 'mods/a.jar');
  const reqs = lookups(ctx, before);
  assert.equal(reqs.filter((x) => x.url.includes('version_files')).length, 1);
  assert.equal(reqs.filter((x) => x.url.includes('fingerprints')).length, 1);
  assert.equal(reqs.find((x) => x.url.includes('version_files')).body.hashes.length, 6);
  const idx = await instances.readIndex(id);
  assert.equal(idx.files['mods/b.jar'].source, 'modrinth');
  assert.equal(idx.files['mods/d.jar'].source, 'curseforge');
  // The others are answered from what was saved.
  const mid = ctx.requestLog.length;
  for (const f of files) await content.findPage(id, `mods/${f.id}.jar`);
  assert.deepEqual(lookups(ctx, mid), []);
});
