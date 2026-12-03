'use strict';
// CurseForge files the author only allows from their website (downloadUrl: null): the pack zip itself and mods inside a pack.
// Junction never builds a download link; it recognises the user's own download by SHA-1, or the CurseForge fingerprint / length.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { makeCtx, tmpDir, sha1, fabricJar } = require('./helpers');
const { Instances } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { Modpacks } = require('../src/core/content/modpacks');
const { PackLink } = require('../src/core/content/packlink');
const { BlockedWatcher, matchesExpected, isNameOf } = require('../src/core/content/blocked');
const { curseFingerprint } = require('../src/core/sources/fingerprint');

const write = (dir, name, body) => { const p = path.join(dir, name); fs.writeFileSync(p, body); return p; };
const NOT = /^This isn't Pack-2\.0\.zip\. Download that exact file from CurseForge and try again\.$/;

test('matching a hand-downloaded file: SHA-1 when given, else the CurseForge fingerprint or the length', async () => {
  const dir = tmpDir();
  const body = Buffer.from('line one\nline two\n');
  const spaced = Buffer.from('line one\r\n  line two\r\n'); // the fingerprint ignores whitespace, the length does not
  const other = Buffer.from('something else entirely');
  const real = write(dir, 'a.zip', body);
  const fp = curseFingerprint(body);
  assert.equal(curseFingerprint(spaced), fp);
  assert.equal(await matchesExpected(real, { fingerprint: fp }), true);
  assert.equal(await matchesExpected(write(dir, 'b.zip', spaced), { fingerprint: fp, size: body.length }), true, 'fingerprint');
  assert.equal(await matchesExpected(real, { fingerprint: 1, size: body.length }), true, 'length');
  assert.equal(await matchesExpected(write(dir, 'c.zip', other), { fingerprint: fp, size: body.length }), false);
  assert.equal(await matchesExpected(real, { sha1: sha1(body), fingerprint: fp, size: body.length }), true);
  assert.equal(await matchesExpected(real, { sha1: sha1(other), fingerprint: fp, size: body.length }), false, 'a SHA-1 from CurseForge is always checked');
  assert.equal(await matchesExpected(write(dir, 'empty.zip', ''), { fingerprint: curseFingerprint(Buffer.alloc(0)) }), false);
  assert.equal(await matchesExpected(path.join(dir, 'missing.zip'), { size: 3 }), false);
  assert.ok(isNameOf('Pack-2.0.zip', 'Pack-2.0 (1).zip'));
  assert.ok(!isNameOf('Pack-2.0.zip', 'Pack-2.0 (final).zip'));
});

test('the Downloads watcher finds a renamed file by its length, and says plainly when the file is wrong', async () => {
  const dir = tmpDir();
  const body = Buffer.from('the real pack bytes');
  const got = [];
  const w = new BlockedWatcher({ acceptManualFile: async (_i, _it, f) => got.push(path.basename(f)) }, null, [{ title: 'P', fileName: 'Pack-2.0.zip', size: body.length, fingerprint: curseFingerprint(body) }], dir);
  const wrong = write(dir, 'Pack-2.0.zip', 'an older pack');
  await w.scan();
  assert.equal(w.status()[0].error, undefined, 'it may still be downloading');
  await w.scan();
  assert.match(w.status()[0].error, NOT);
  await w.offer([wrong]);
  assert.match(w.message, NOT);
  await w.offer([write(tmpDir(), 'holiday.zip', 'photos')]);
  assert.match(w.message, NOT);
  assert.equal(got.length, 0);
  write(dir, 'renamed by me.zip', body);
  await w.scan();
  assert.deepEqual(got, ['renamed by me.zip']);
  assert.ok(w.completed && w.status()[0].done);
});

// ------------------------------------------------------------------ a CurseForge pack whose newer zip is blocked

const API = 'https://api.curseforge.com';
function fakeCurseForge() {
  const jar = (id) => fabricJar(id, id, '1.0.0');
  const jars = { 11: jar('alpha'), 12: jar('beta'), 13: jar('locked') };
  const packZip = (version, ids) => {
    const z = new AdmZip();
    z.addFile('manifest.json', Buffer.from(JSON.stringify({ manifestType: 'minecraftModpack', name: 'Shadow', version, minecraft: { version: '1.21.1', modLoaders: [{ id: 'neoforge-21.1.1', primary: true }] }, files: ids.map((i) => ({ projectID: i, fileID: i * 100, required: true })), overrides: 'overrides' })));
    z.addFile('overrides/config/shadow.toml', Buffer.from(`version = "${version}"`));
    z.addFile('overrides/config/steady.toml', Buffer.from('steady = true')); // the same in both versions
    return z.toBuffer();
  };
  const zips = { 901: packZip('1.0', [11]), 902: packZip('2.0', [12, 13]) };
  const file = (id, modId, fileName, body, url) => ({ id, modId, displayName: fileName, fileName, releaseType: 1, fileDate: `2026-0${id === 901 ? 1 : 2}-01T00:00:00Z`, fileLength: body.length, fileFingerprint: curseFingerprint(body), downloadUrl: url, hashes: [{ algo: 1, value: sha1(body) }], gameVersions: ['1.21.1', 'NeoForge'], dependencies: [] });
  const files = {
    901: file(901, 900, 'Pack-1.0.zip', zips[901], 'https://edge.forgecdn.net/files/9/1/Pack-1.0.zip'),
    902: file(902, 900, 'Pack-2.0.zip', zips[902], null),
    1100: file(1100, 11, 'alpha.jar', jars[11], 'https://edge.forgecdn.net/files/1/1/alpha.jar'),
    1200: file(1200, 12, 'beta.jar', jars[12], 'https://edge.forgecdn.net/files/1/2/beta.jar'),
    1300: file(1300, 13, 'locked.jar', jars[13], null),
  };
  const mod = (id, slug, classId) => ({ id, slug, name: id === 900 ? 'Shadow Pack' : slug, classId, links: { websiteUrl: `https://www.curseforge.com/minecraft/${classId === 4471 ? 'modpacks' : 'mc-mods'}/${slug}` }, latestFilesIndexes: [] });
  const mods = { 900: mod(900, 'shadow', 4471), 11: mod(11, 'alpha', 6), 12: mod(12, 'beta', 6), 13: mod(13, 'locked', 6) };
  const asked = [];
  const routes = [
    ['POST', `${API}/v1/mods/files`, (_u, b) => ({ json: { data: b.fileIds.map((i) => files[i]).filter(Boolean) } })],
    ['POST', `${API}/v1/mods`, (_u, b) => ({ json: { data: b.modIds.map((i) => mods[i]).filter(Boolean) } })],
    ['GET', new RegExp(`^${API}/v1/mods/900/files\\?`), () => ({ json: { data: [files[902], files[901]], pagination: { totalCount: 2 } } })],
    ['GET', /forgecdn\.net/, (u) => { asked.push(u); return { body: u.endsWith('.zip') ? zips[901] : u.endsWith('alpha.jar') ? jars[11] : jars[12] }; }],
  ];
  return { routes, zips, jars, asked };
}

test('updating to a pack zip with no downloadUrl: nothing is touched until the right download is there, then the normal update runs', async () => {
  const api = fakeCurseForge();
  const ctx = await makeCtx(api.routes, { cfKey: 'k' });
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const modpacks = new Modpacks(ctx, instances, content, sources);
  const packs = new PackLink(ctx, instances, content, modpacks, sources);
  const first = await modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 901 });
  const id = first.instance.id;
  await packs.label(id);

  const need = await modpacks.missingArchive({ source: 'curseforge', projectId: 900, versionId: 902 });
  assert.equal(need.fileName, 'Pack-2.0.zip');
  assert.equal(need.packName, 'Shadow Pack');
  assert.equal(need.pageUrl, 'https://www.curseforge.com/minecraft/modpacks/shadow/files/902', "the file's web page, not a download link");
  await assert.rejects(packs.preview(id, 902), { code: 'PACK_BLOCKED' });
  await assert.rejects(packs.applyVersion(id, 902), { code: 'PACK_BLOCKED' });
  assert.deepEqual(await packs.history(id), [], 'no backup, nothing removed');
  assert.deepEqual((await instances.listContent(id, 'mod')).map((m) => m.fileName), ['alpha.jar']);

  const downloads = tmpDir();
  const theirs = write(downloads, 'Pack-2.0.zip', api.zips[902]);
  await assert.rejects(modpacks.acceptPackZip(need, write(tmpDir(), 'Pack-1.0.zip', api.zips[901])), { message: NOT });
  assert.ok(await modpacks.missingArchive({ source: 'curseforge', projectId: 900, versionId: 902 }));
  const w = new BlockedWatcher({ acceptManualFile: (_i, item, f) => modpacks.acceptPackZip(item, f) }, null, [{ ...need, title: need.packName }], downloads);
  await w.scan();
  assert.ok(w.completed);
  assert.ok(fs.existsSync(theirs), 'copied, not moved');
  assert.equal(await modpacks.missingArchive({ source: 'curseforge', projectId: 900, versionId: 902 }), null);

  const review = await packs.preview(id, 902);
  assert.equal(review.to.versionName.includes('2.0'), true);
  assert.ok(review.added.length >= 2);
  const r = await packs.applyVersion(id, 902);
  assert.deepEqual(r.blocked.map((b) => [b.fileName, b.pageUrl]), [['locked.jar', 'https://www.curseforge.com/minecraft/mc-mods/locked/files/1300']]);
  const jarsDir = tmpDir();
  const mw = new BlockedWatcher(content, id, r.blocked, jarsDir);
  write(jarsDir, 'something.jar', api.jars[13]); // renamed
  await mw.scan();
  assert.ok(mw.completed);
  const mods = await instances.listContent(id, 'mod');
  assert.deepEqual(mods.map((m) => m.fileName).sort(), ['beta.jar', 'locked.jar']);
  assert.ok(mods.every((m) => m.fromPack), 'the pack layer stays locked');
  assert.ok(!api.asked.some((u) => /Pack-2\.0|locked\.jar/.test(u)), 'blocked files were never requested');
  await packs.undo(id, r.backup);
  assert.deepEqual((await instances.listContent(id, 'mod')).map((m) => m.fileName), ['alpha.jar']);

  // A new install of the blocked version uses the same cached copy.
  const fresh = await modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 902 });
  assert.equal(fresh.instance.pack.versionId, 902);
});

test('a new install of a blocked pack zip asks for the file instead of downloading', async () => {
  const api = fakeCurseForge();
  const ctx = await makeCtx(api.routes, { cfKey: 'k' });
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const modpacks = new Modpacks(ctx, instances, new ContentManager(ctx, instances, sources), sources);
  await assert.rejects(modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 902 }), (e) => e.code === 'PACK_BLOCKED' && /Download Pack-2\.0\.zip there/.test(e.message) && e.blockedPack.versionId === 902);
  assert.equal(await modpacks.scanFromSource({ source: 'curseforge', projectId: 900, versionId: 902 }), null);
  assert.deepEqual(await instances.list(), []);
  assert.deepEqual(api.asked, []);
});

test('the windows: Update stays off for a blocked pack, and a blocked answer never becomes a failed task', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(read('src/renderer/pack.js'), /if \(p\.blockedPack\) \{[\s\S]{0,200}goBtn\.disabled = true;/);
  assert.match(read('src/renderer/dialogs.js'), /'Open on CurseForge'[\s\S]*'Choose file…'/);
  assert.match(read('src/main/main.js'), /if \(target\.ask\) return target\.ask;[\s\S]{0,300}Comparing modpack versions/);
});

// ------------------------------------------------------------------ what testing with a real blocked pack turned up

async function installed() {
  const api = fakeCurseForge();
  const ctx = await makeCtx(api.routes, { cfKey: 'k' });
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const modpacks = new Modpacks(ctx, instances, content, sources);
  const packs = new PackLink(ctx, instances, content, modpacks, sources);
  const give = async (versionId) => {
    const dir = tmpDir();
    write(dir, `Pack-${versionId === 901 ? '1' : '2'}.0.zip`, api.zips[versionId]);
    return modpacks.resolveManual({ source: 'curseforge', projectId: 900, versionId }, dir);
  };
  return { api, ctx, instances, content, modpacks, packs, give };
}

test('a zip already in Downloads or the cache is used without asking', async () => {
  const { modpacks, give } = await installed();
  const ref = { source: 'curseforge', projectId: 900, versionId: 902 };
  assert.equal((await modpacks.resolveManual(ref, tmpDir())).need.fileName, 'Pack-2.0.zip');
  assert.deepEqual((await give(902)).file, { name: 'Pack-2.0.zip', from: 'downloads' });
  assert.deepEqual((await modpacks.resolveManual(ref, tmpDir())).file, { name: 'Pack-2.0.zip', from: 'cache' });
  assert.deepEqual(await modpacks.resolveManual({ ...ref, versionId: 901 }, tmpDir()), {}, 'Junction can download this one');
});

test('without the installed version\'s zip, configs are compared with the files on disk; edited ones are listed as replaced', async () => {
  const { ctx, instances, modpacks, packs, give } = await installed();
  await give(902);
  const r = await modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 902 });
  const id = r.instance.id;
  const cfg = path.join(instances.gameDir(id), 'config', 'shadow.toml');
  // pretend the installed version is one whose zip Junction does not have, and move to the downloadable 901
  const meta = path.join(instances.instDir(id), 'instance.json');
  const inst = JSON.parse(fs.readFileSync(meta, 'utf8'));
  fs.writeFileSync(meta, JSON.stringify({ ...inst, pack: { ...inst.pack, versionName: '2.0:' } }));
  fs.rmSync(modpacks.archivePath('curseforge', 902, 'Pack-2.0.zip'));

  let p = await packs.preview(id, 901);
  assert.equal(p.exact, false);
  assert.equal(p.missing.noFile, true);
  assert.equal(p.from.versionName, '2.0', 'no stray colon');
  assert.deepEqual(p.config.replaced, ['config/shadow.toml']);
  assert.deepEqual(p.config.added, [], 'a file that is there is never "new"');
  fs.writeFileSync(cfg, 'version = "1.0"');
  p = await packs.preview(id, 901);
  assert.equal(p.config.same, 2);
  fs.rmSync(cfg);
  assert.deepEqual((await packs.preview(id, 901)).config.added, ['config/shadow.toml']);
  assert.ok(ctx);
});

test("without the installed version's zip nothing can be known unchanged: the review names the zip, and every differing config is replaced", async () => {
  const { instances, modpacks, packs, give } = await installed();
  await give(902);
  const id = (await modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 902 })).instance.id;
  const steady = path.join(instances.gameDir(id), 'config', 'steady.toml');
  fs.writeFileSync(steady, 'my own setting');
  const zip902 = modpacks.archivePath('curseforge', 902, 'Pack-2.0.zip');
  fs.rmSync(zip902);

  const p = await packs.preview(id, 901);
  assert.equal(p.exact, false);
  assert.equal(p.missing.fileName, 'Pack-2.0.zip');
  assert.equal(p.missing.pageUrl, 'https://www.curseforge.com/minecraft/modpacks/shadow/files/902');
  assert.deepEqual(p.config.kept, []);
  assert.ok(p.config.replaced.includes('config/steady.toml'));
  const r = await packs.applyVersion(id, 901, { exact: p.exact });
  assert.equal(fs.readFileSync(steady, 'utf8'), 'steady = true');
  await packs.undo(id, r.backup);
  assert.equal(fs.readFileSync(steady, 'utf8'), 'my own setting');

  // A review that promised an exact comparison is held to it: if the old zip is gone by then, nothing happens.
  await give(902);
  assert.deepEqual((await packs.preview(id, 901)).config.kept, ['config/steady.toml'], 'with the zip back the comparison is exact');
  fs.rmSync(zip902);
  const before = (await packs.history(id)).length;
  await assert.rejects(packs.applyVersion(id, 901, { exact: true }), { message: /can no longer read the .*Nothing was changed/ });
  assert.equal(fs.readFileSync(steady, 'utf8'), 'my own setting');
  assert.equal((await packs.history(id)).length, before);
});

test('a config the pack ships unchanged keeps your version through an update; a reinstall still resets it', async () => {
  const { instances, modpacks, packs, give } = await installed();
  const id = (await modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 901 })).instance.id;
  const steady = path.join(instances.gameDir(id), 'config', 'steady.toml');
  const shadow = path.join(instances.gameDir(id), 'config', 'shadow.toml');
  await give(902);
  fs.writeFileSync(steady, 'my own setting');
  const p = await packs.preview(id, 902);
  assert.equal(p.exact, true);
  assert.deepEqual(p.config.kept, ['config/steady.toml']);
  assert.deepEqual(p.config.replaced, [], 'a file the pack did not change is not listed as replaced');
  assert.deepEqual(p.config.changed, ['config/shadow.toml']);
  await packs.applyVersion(id, 902, { exact: p.exact });
  assert.equal(fs.readFileSync(steady, 'utf8'), 'my own setting');
  assert.equal(fs.readFileSync(shadow, 'utf8'), 'version = "2.0"');

  // Deleted by you: it comes back.
  fs.rmSync(steady);
  assert.deepEqual((await packs.preview(id, 901)).config.restored, ['config/steady.toml']);
  await packs.applyVersion(id, 901);
  assert.equal(fs.readFileSync(steady, 'utf8'), 'steady = true');

  fs.writeFileSync(steady, 'my own setting');
  await packs.applyVersion(id, 901, { action: 'reinstall' });
  assert.equal(fs.readFileSync(steady, 'utf8'), 'steady = true', 'reinstalling puts every config back');
});

test('with both zips: your edited config is listed as replaced, and Undo brings back every overwritten file', async () => {
  const { instances, modpacks, packs, give } = await installed();
  const first = await modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 901 });
  const id = first.instance.id;
  const cfg = path.join(instances.gameDir(id), 'config', 'shadow.toml');
  await give(902);
  assert.deepEqual((await packs.preview(id, 902)).config.changed, ['config/shadow.toml'], 'untouched by you: just changed by the pack');
  fs.writeFileSync(cfg, 'my own setting');
  const p = await packs.preview(id, 902);
  assert.deepEqual([p.config.replaced, p.config.changed, p.config.kept], [['config/shadow.toml'], [], []], 'the pack changed it and so did you: replaced');
  const r = await packs.applyVersion(id, 902, { exact: p.exact });
  assert.equal(fs.readFileSync(cfg, 'utf8'), 'version = "2.0"');
  await packs.undo(id, r.backup);
  assert.equal(fs.readFileSync(cfg, 'utf8'), 'my own setting');
});

test('listing a mods folder while a manual download is being added never loses the pack record', async () => {
  const { api, instances, content, modpacks, packs, give } = await installed();
  await give(902);
  const r = await modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 902 });
  const id = r.instance.id;
  await packs.label(id);
  const jar = write(tmpDir(), 'locked.jar', api.jars[13]);
  const read = instances.readIndex.bind(instances);
  let once = true;
  instances.readIndex = async (i) => {
    const snapshot = await read(i);
    if (once) { once = false; await content.acceptManualFile(id, r.blocked[0], jar); } // arrives while the list is being built
    return snapshot;
  };
  const listed = await instances.listContent(id, 'mod');
  instances.readIndex = read;
  assert.equal(listed.find((m) => m.fileName === 'locked.jar').fromPack, true);
  const entry = (await instances.readIndex(id)).files['mods/locked.jar'];
  assert.equal(entry.fromPack, true);
  assert.equal(entry.source, 'curseforge');

  // An instance already damaged this way is put right by the next review.
  await instances.withIndex(id, (idx) => { idx.files['mods/locked.jar'] = { sha1: entry.sha1, meta: entry.meta, metaSize: entry.metaSize, metaMtime: entry.metaMtime }; });
  await give(901);
  const p = await packs.preview(id, 901);
  assert.deepEqual(p.covered, []);
  assert.equal(p.keptAdditions, 0);
  assert.equal((await instances.readIndex(id)).files['mods/locked.jar'].fromPack, true);
});

test('the "your additions" line agrees with the list of mods you added that the pack now includes', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/pack.js'), 'utf8');
  const start = src.indexOf('function additionsLine');
  const line = new Function(`${src.slice(start, src.indexOf('// ----', start))}; return additionsLine;`)();
  assert.equal(line(0, 0), 'You have no additions of your own.');
  assert.match(line(0, 1), /^Apart from the mod listed under “Mods you added that the pack now includes”/);
  assert.equal(line(1, 1), '1 other file you added yourself stays.');
  assert.equal(line(3, 0), '3 files you added yourself stay.');
  assert.match(src, /'Mods you added that the pack now includes'/);
});

test('CurseForge version names lose the punctuation before a subtitle', () => {
  const { cleanCfVersion } = require('../src/core/sources/curseforge');
  assert.equal(cleanCfVersion('Arcadia Shadowfall v1.3.0: The Return', ['1.21.1']), '1.3.0');
});

test('files a pack overwrites outside config/ are backed up too, and Undo removes the ones it added', async () => {
  const { instances, modpacks, packs } = await installed();
  const r = await modpacks.installFromSource({ source: 'curseforge', projectId: 900, versionId: 901 });
  const dir = instances.gameDir(r.instance.id);
  const options = write(dir, 'options.txt', 'mine');
  const stamp = await packs.backup(r.instance.id, { action: 'update' }, { overrides: ['options.txt', 'added-by-pack.txt', 'config/shadow.toml'] });
  fs.writeFileSync(options, 'the pack\'s');
  const added = write(dir, 'added-by-pack.txt', 'new');
  await packs.undo(r.instance.id, stamp);
  assert.equal(fs.readFileSync(options, 'utf8'), 'mine');
  assert.equal(fs.existsSync(added), false);
});
