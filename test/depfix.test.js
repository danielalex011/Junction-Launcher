'use strict';
// Mods that can't start together (v0.2.11): reading what jars declare, the check before launch, the fix review
// (library versions, clashes), applying it with a backup, and Undo.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { mavenCompare, inMaven, inFabric, tooOld, readJar, checkMods, discouraged, problemText } = require('../src/core/content/modreqs');
const { Instances } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { Modpacks } = require('../src/core/content/modpacks');
const { PackLink } = require('../src/core/content/packlink');
const { DepFix } = require('../src/core/content/depfix');
const { makeCtx, sha1, fabricJar, classFile } = require('./helpers');

/** A NeoForge jar. deps: [[modId, range, type]]; nested: [jar buffers] (jar-in-jar). */
function neoJar(modId, version, deps = [], { nested = [] } = {}) {
  const zip = new AdmZip();
  const toml = [`modLoader="javafml"`, `license="MIT"`, `[[mods]]`, `modId="${modId}" # a comment`, `version="${version}"`, `displayName="${modId[0].toUpperCase()}${modId.slice(1)}"`, `description='''`, `[[mods]]`, `'''`,
    ...deps.flatMap(([id, range, type = 'required']) => [`[[dependencies.${modId}]]`, `modId="${id}"`, `type="${type}"`, `versionRange="${range}" #why`, `side="BOTH"`])].join('\n');
  zip.addFile('META-INF/neoforge.mods.toml', Buffer.from(toml));
  if (nested.length) {
    nested.forEach((b, i) => zip.addFile(`META-INF/jarjar/n${i}.jar`, b));
    zip.addFile('META-INF/jarjar/metadata.json', Buffer.from(JSON.stringify({ jars: nested.map((b, i) => ({ path: `META-INF/jarjar/n${i}.jar` })) })));
  }
  return zip.toBuffer();
}

const env = { loader: 'neoforge', loaderVersion: '21.1.265', mcVersion: '1.21.1' };
const files = (...jars) => jars.map((b, i) => ({ rel: `mods/${i}.jar`, jar: readJar(b) }));

test('Maven and Fabric version ranges', () => {
  assert.ok(mavenCompare('13.0.8', '13.0.11') < 0);
  assert.ok(mavenCompare('1.0-beta', '1.0') < 0);
  assert.ok(mavenCompare('21.0.110-beta', '21.1.265') < 0);
  assert.equal(mavenCompare('1.0.0', '1'), 0);
  assert.equal(inMaven('13.0.8', '[13.0.11,)'), false);
  assert.equal(inMaven('1.4.18', '[1.5.44,1.6)'), false);
  assert.equal(inMaven('2', '(,1.0],[2,)'), true);
  assert.equal(inMaven('1.0', '9.9'), true, 'a bare version only recommends');
  assert.equal(inFabric('0.5.4', '>=0.5.5'), false);
  assert.equal(inFabric('1.2.9', '~1.2'), true);
  assert.equal(inFabric('2.0.0', ['1.x', '^2']), true);
  assert.equal(inFabric('2.0.0', '>=1 <2'), false);
  assert.equal(inFabric('mc1.20.1-0.5.8', '>=0.5'), false, 'Fabric Loader refuses to order a version that is not semantic');
  assert.equal(inFabric('mc1.20.1-0.5.8', '>=mc1.20.1-0.5.8'), true, '...but it equals itself');
  assert.equal(inFabric('mc1.20.1-0.5.8', '*'), true);
});

test('version numbers of any style compare the way Maven and Fabric Loader compare them', () => {
  // Each pair is "older, newer". (All checked against maven-artifact 3.8.5 itself.)
  for (const [a, b] of [['1.1.3', '1.1.3d'], ['1.1.3d', '1.1.4'], ['2.0.1', '2.0.1.5'], ['2.0.1.5', '2.0.1.50'], ['1.21.1-3.4.0-neoforge', '1.21.1-3.10.0-neoforge'],
    ['1.0.0-alpha.2', '1.0.0-beta'], ['1.0.0-beta.4', '1.0.0-beta.10'], ['1.0.0-beta.10', '1.0.0-rc1'], ['1.0.0-rc.2', '1.0.0'], ['1.0-SNAPSHOT', '1.0'], ['21.1.0', '21.1.38'], ['47.2.0', '47.4.1'], ['2024.07.28', '2024.10.01']]) {
    assert.ok(mavenCompare(a, b) < 0, `${a} is older than ${b}`);
    assert.ok(mavenCompare(b, a) > 0, `${b} is newer than ${a}`);
  }
  assert.equal(mavenCompare('1.0.0.Final', '1'), 0);
  assert.equal(inMaven('1.21.1-3.4.0-neoforge', '[1.21.1-3.4.0,)'), true);
  assert.equal(inMaven('1.1.3d', '[1.1.3,1.1.4)'), true);
  assert.equal(inFabric('0.9.5+mc1.21.1', '>=0.9.5'), true, 'build metadata does not count');
  assert.equal(inFabric('2.0.1.5', '>=2.0.1.4'), true);
  assert.equal(inFabric('1.0.0-beta.10', '>1.0.0-beta.4'), true);
  assert.equal(inFabric('1.0.0-rc.2', '>=1.0.0'), false);
  assert.equal(inFabric('1', '1.0.x'), true);
});

test('which side is too old, for every kind of range', () => {
  const old = (version, format, range) => tooOld(version, { format, range });
  assert.equal(old('1.0', 'fabric', '>=2.0.0 <3.0.0'), true);
  assert.equal(old('1.0', 'fabric', '^2.0.0'), true);
  assert.equal(old('1.0', 'fabric', '2.x'), true);
  assert.equal(old('1.0', 'fabric', ['~2.1', '>=3']), true);
  assert.equal(old('3.0', 'fabric', '<3.0'), false);
  assert.equal(old('4.0', 'fabric', ['~2.1', '^3']), false);
  assert.equal(old('1.0', 'quilt', '2.1.0'), true);
  assert.equal(old('3.0', 'quilt', { all: ['>=2', '<3'] }), false);
  assert.equal(old('1.4.18', 'maven', '[1.5.44,1.6)'), true);
  assert.equal(old('1.7', 'maven', '[1.5.44,1.6)'), false);
});

/** A Quilt jar: `loader` is merged into quilt_loader. */
function quiltJar(id, version, loader = {}, minecraft = undefined) {
  const zip = new AdmZip();
  zip.addFile('quilt.mod.json', Buffer.from(JSON.stringify({ schema_version: 1, quilt_loader: { group: 'test', id, version, metadata: { name: id[0].toUpperCase() + id.slice(1) }, ...loader }, minecraft })));
  return zip.toBuffer();
}

test('quilt.mod.json: depends and breaks in all their shapes, provides, and quilt.mod.json before fabric.mod.json', () => {
  const quilt = { loader: 'quilt', loaderVersion: '0.26.0', mcVersion: '1.21.1' };
  const found = checkMods(files(
    quiltJar('base', '1.4.0', { provides: ['group:oldname'] }),
    quiltJar('user', '1.0.0', { depends: [
      'group:oldname',
      { id: 'base', versions: '1.2.0' }, // "this or newer, same major"
      { id: 'base', versions: { any: ['>=3', { all: ['>=1', '<2'] }] } },
      { id: 'gone', optional: true },
      [{ id: 'either' }, { id: 'base' }],
      { id: 'excused', unless: 'base' },
      { id: 'serverthing', environment: 'dedicated_server' },
      { id: 'quilt_loader', versions: '>=0.20.0' },
      { id: 'minecraft', versions: ['1.21.1', '1.21.0'] },
    ] }),
  ), quilt);
  assert.deepEqual(found, []);
  const wrong = checkMods(files(
    quiltJar('base', '1.4.0'),
    quiltJar('rival', '1.0.0'),
    quiltJar('user', '1.0.0', { depends: [{ id: 'base', versions: '2.0.0' }, [{ id: 'one' }, { id: 'two' }]], breaks: [{ id: 'rival', unless: 'peace' }, { id: 'base', versions: '<1.0.0' }] }),
    quiltJar('serveronly', '1.0.0', { depends: ['nothing-here'] }, { environment: 'dedicated_server' }),
  ), quilt);
  assert.deepEqual(wrong.map(problemText).sort(), [
    'User doesn\'t work together with Rival.',
    'User needs Base version 2.0.0, but 1.4.0 is installed.',
    'User needs one or two, which isn\'t installed.',
  ]);
  const both = new AdmZip(quiltJar('twofaced', '2.0.0'));
  both.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'twofaced', version: '1.0.0', depends: { nothing: '*' } })));
  assert.deepEqual(checkMods(files(both.toBuffer()), quilt), [], 'Quilt reads quilt.mod.json');
  assert.deepEqual(checkMods(files(both.toBuffer()), { ...quilt, loader: 'fabric' }).map((p) => p.modId), ['nothing'], 'Fabric reads fabric.mod.json');
});

test('Forge mods.toml, and what is only advice: NeoForge "discouraged" and Fabric "conflicts"', () => {
  const forge = (modId, version, deps = '') => { const zip = new AdmZip(); zip.addFile('META-INF/mods.toml', Buffer.from(`modLoader="javafml"\n[[mods]]\nmodId="${modId}"\nversion="${version}"\n${deps}`)); return zip.toBuffer(); };
  const dep = (of, id, mandatory, range) => `[[dependencies.${of}]]\nmodId="${id}"\nmandatory=${mandatory}\nversionRange="${range}"\nside="BOTH"\n`;
  const old = { loader: 'forge', loaderVersion: '47.2.0', mcVersion: '1.20.1' };
  const found = checkMods(files(forge('lib', '1.1.3d'), forge('a', '1.0', dep('a', 'lib', true, '[1.1.4,)') + dep('a', 'gone', false, '[1,)') + dep('a', 'forge', true, '[47.3,)') + dep('a', 'minecraft', true, '[1.20,1.21)'))), old);
  assert.deepEqual(found.map((p) => `${p.kind}:${p.modId}`), ['version:lib', 'version:forge']);
  assert.deepEqual(checkMods(files(forge('lib', '1.0'), forge('a', '1.0', dep('a', 'lib', false, '[2,)'))), old).map((p) => p.kind), ['version'], 'an optional mod that is there still has to be the right one');
  const advised = [neoJar('a', '1.0', [['b', '', 'discouraged']]), neoJar('b', '1.0')];
  assert.deepEqual(checkMods(files(...advised), env), []);
  assert.deepEqual(discouraged(files(...advised), env).map(problemText), ['A advises against using it with B.']);
  const fabric = [fabricJar('a', 'A', '1.0', { conflicts: { b: '<2' } }), fabricJar('b', 'B', '1.5')];
  const f = { loader: 'fabric', loaderVersion: '0.17.0', mcVersion: '1.21.1' };
  assert.deepEqual([checkMods(files(...fabric), f).length, discouraged(files(...fabric), f).length], [0, 1]);
  assert.deepEqual(checkMods(files(fabricJar('a', 'A', '1.0', { depends: { minecraft: '~1.21' } })), { ...f, mcVersion: '25w14a' }), [], 'snapshots are not judged');
});

test('no newer library anywhere: the mod asking gets an older version that fits instead', async () => {
  const older = neoJar('addon', '1.5', [['lib', '[1.0,)']]);
  const ctx = await makeCtx([
    ['GET', /\/project\/ADDON\/version/, () => ({ json: [{ id: 'a15', project_id: 'ADDON', version_number: '1.5', version_type: 'release', date_published: '2026-01-01T00:00:00Z', game_versions: ['1.21.1'], loaders: ['neoforge'], dependencies: [],
      files: [{ url: 'https://cdn.modrinth.com/addon-1.5.jar', filename: 'addon-1.5.jar', hashes: { sha1: sha1(older) }, size: older.length, primary: true }] }] })],
    ['GET', /\/project\/ADDON$/, () => ({ json: { id: 'ADDON', slug: 'addon', title: 'Addon', project_type: 'mod' } })],
    ['GET', /cdn\.modrinth\.com/, () => ({ body: older })],
  ]);
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const packs = new PackLink(ctx, instances, content, new Modpacks(ctx, instances, content, sources), sources);
  const inst = await instances.create({ name: 'Old lib', mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.265' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  fs.mkdirSync(mods, { recursive: true });
  fs.writeFileSync(path.join(mods, 'lib-1.0.jar'), neoJar('lib', '1.0')); // from nowhere Junction can look
  fs.writeFileSync(path.join(mods, 'addon-2.0.jar'), neoJar('addon', '2.0', [['lib', '[2.0,)']]));
  await instances.listContent(inst.id, 'mod');
  await instances.withIndex(inst.id, (idx) => { Object.assign(idx.files['mods/addon-2.0.jar'], { source: 'modrinth', projectId: 'ADDON', versionId: 'a20', title: 'Addon' }); });
  const plan = await new DepFix(ctx, instances, content, sources, packs).plan(inst.id);
  assert.deepEqual(plan.changes.map((c) => [c.title, c.from, c.to]), [['Addon', '2.0', '1.5']]);
  assert.deepEqual(plan.choices, []);
});

test('the check: too old, missing, optional, incompatible, duplicates, nested jars, and what NeoForge 1.21.1 still accepts', () => {
  const found = checkMods(files(
    neoJar('lib', '1.0'),
    neoJar('user', '1.0', [['lib', '[2.0,)'], ['gone', ''], ['absent', '[1,)', 'optional'], ['minecraft', '[1.21,1.21.1)'], ['neoforge', '[21.0,21.1)'], ['cam', '', 'incompatible'], ['inner', '[2,)']]),
    neoJar('cam', '1.9'),
    neoJar('holder', '1.0', [], { nested: [neoJar('inner', '2.5')] }),
    neoJar('cam', '2.0'),
  ), env);
  assert.deepEqual(found.map((p) => `${p.kind}:${p.modId}`).sort(), ['duplicate:cam', 'incompatible:cam', 'missing:gone', 'version:lib']);
  assert.match(problemText(found.find((p) => p.kind === 'version')), /^User needs Lib 2\.0 or newer, but 1\.0 is installed\.$/);
  const fabric = checkMods(files(fabricJar('a', 'A', '1.0', { depends: { mixinextras: '>=9', b: '>=2' }, breaks: { c: '*' } }), fabricJar('b', 'B', '1.0'), fabricJar('c', 'C', '1.0')), { loader: 'fabric', loaderVersion: '0.16.0', mcVersion: '1.21.1' });
  assert.deepEqual(fabric.map((p) => `${p.kind}:${p.modId}`).sort(), ['incompatible:c', 'version:b']);
});

/** A NeoForge instance with Lib 1.0 (too old for User), Shoulder (clashes with Third) and Third plus Extra, which needs Third. */
async function setup({ linked = false } = {}) {
  const jars = {
    'lib-2.0.jar': neoJar('lib', '2.0'),
    'lib-3.0.jar': neoJar('lib', '3.0', [['neoforge', '[99,)']]),
    'lib-1.0.jar': neoJar('lib', '1.0'),
  };
  const version = (id, number, type, date) => ({
    id, project_id: 'LIB', version_number: number, version_type: type, date_published: date, game_versions: ['1.21.1'], loaders: ['neoforge'], dependencies: [],
    files: [{ url: `https://cdn.modrinth.com/lib-${number}.jar`, filename: `lib-${number}.jar`, hashes: { sha1: sha1(jars[`lib-${number}.jar`]) }, size: jars[`lib-${number}.jar`].length, primary: true }],
  });
  const ctx = await makeCtx([
    ['GET', /\/project\/LIB\/version/, () => ({ json: [version('v3', '3.0', 'release', '2026-03-01T00:00:00Z'), version('v2', '2.0', 'release', '2026-02-01T00:00:00Z'), version('v1', '1.0', 'release', '2026-01-01T00:00:00Z')] })],
    ['GET', /\/project\/LIB$/, () => ({ json: { id: 'LIB', slug: 'lib', title: 'Lib', project_type: 'mod', client_side: 'required', server_side: 'required' } })],
    ['GET', /cdn\.modrinth\.com/, (url) => ({ body: jars[url.split('/').pop()] })],
  ]);
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const modpacks = new Modpacks(ctx, instances, content, sources);
  const packs = new PackLink(ctx, instances, content, modpacks, sources);
  const fix = new DepFix(ctx, instances, content, sources, packs);
  const inst = await instances.create({ name: 'Clash', mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.265' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  fs.mkdirSync(mods, { recursive: true });
  const put = (name, buf) => fs.writeFileSync(path.join(mods, name), buf);
  put('lib-1.0.jar', jars['lib-1.0.jar']);
  put('user.jar', neoJar('user', '1.0', [['lib', '[2.0,)']]));
  put('shoulder.jar', neoJar('shoulder', '5.3', [['third', '', 'incompatible']]));
  put('third.jar', neoJar('third', '1.9'));
  put('extra.jar', neoJar('extra', '1.0', [['third', '[1,)']]));
  await instances.listContent(inst.id, 'mod');
  await instances.withIndex(inst.id, (idx) => {
    Object.assign(idx.files['mods/lib-1.0.jar'], { source: 'modrinth', projectId: 'LIB', versionId: 'v1', versionName: '1.0', title: 'Lib' });
    if (linked) Object.assign(idx.files['mods/lib-1.0.jar'], { fromPack: true, packFile: { rel: 'mods/lib-1.0.jar', sha1: sha1(jars['lib-1.0.jar']) } });
  });
  if (linked) await instances.update(inst.id, { pack: { source: 'modrinth', projectId: 'MAIN', versionId: 'm1', name: 'Main Pack' } });
  return { ctx, instances, content, packs, fix, id: inst.id, mods, jars };
}

const listing = (dir) => Object.fromEntries(fs.readdirSync(dir).sort().map((n) => [n, sha1(fs.readFileSync(path.join(dir, n)))]));
const index = (s) => JSON.parse(fs.readFileSync(path.join(s.instances.instDir(s.id), 'content.json'), 'utf8')).files;

test('the fix: a newer library that the instance can run, a clash you pick from, a backup, and Undo puts everything back', async () => {
  const s = await setup({ linked: true });
  assert.equal((await s.fix.check(s.id)).problems.length, 2);
  const before = listing(s.mods);
  const p = await s.fix.plan(s.id);
  assert.deepEqual(listing(s.mods), before, 'the review changes nothing');
  assert.deepEqual(p.changes.map((c) => [c.title, c.from, c.to, c.pack]), [['Lib', '1.0', '2.0', 'Main Pack']], '3.0 needs a newer NeoForge, so 2.0');
  assert.equal(p.choices.length, 1);
  assert.equal(p.choices[0].kind, 'incompatible');
  const third = p.choices[0].options.find((o) => o.title === 'Third');
  assert.deepEqual(third.also.map((a) => a.title), ['Extra'], 'turning Third off takes the mod that needs it along');
  await assert.rejects(s.fix.apply(s.id, { token: p.token, off: ['mods/user.jar'] }), /out of date/);
  const r = await s.fix.apply(s.id, { token: p.token, off: [third.rel] });
  assert.deepEqual(r.remaining, []);
  assert.deepEqual(Object.keys(listing(s.mods)), ['extra.jar.disabled', 'lib-2.0.jar', 'shoulder.jar', 'third.jar.disabled', 'user.jar']);
  const e = index(s)['mods/lib-2.0.jar'];
  assert.deepEqual([e.fromPack, e.packChanged, e.versionId, e.packFile.rel], [true, true, 'v2', 'mods/lib-1.0.jar'], 'still the pack\'s file, marked as changed');
  assert.equal((await s.packs.history(s.id))[0].action, 'fix');
  const config = path.join(s.instances.gameDir(s.id), 'config', 'later.toml');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, 'written after the fix');
  await s.packs.undo(s.id, r.backup);
  assert.deepEqual(listing(s.mods), before);
  assert.equal(index(s)['mods/lib-1.0.jar'].versionId, 'v1');
  assert.equal(index(s)['mods/lib-2.0.jar'], undefined);
  assert.ok(fs.existsSync(config), 'undoing a fix leaves everything else alone');
});

test('the fix: the second pack\'s copy is preferred, and goes into its layer', async () => {
  const s = await setup({ linked: true });
  const pack2 = { source: 'modrinth', projectId: 'SECOND', versionId: 's1', name: 'Second Pack' };
  await s.instances.update(s.id, { pack2 });
  const two = s.jars['lib-2.0.jar']; // the very same bytes as the site's: zips carry a time stamp
  await s.packs.saveRecord(s.id, pack2, { format: 'mrpack', mcVersion: '1.21.1', config: [], files: [{ rel: 'mods/lib-2.0.jar', type: 'mod', source: 'modrinth', projectId: 'LIB', versionId: 'v2', versionName: '2.0', sha1: sha1(two), urls: ['https://cdn.modrinth.com/lib-2.0.jar'] }] }, 'pack2');
  const p = await s.fix.plan(s.id);
  assert.equal(p.changes[0].via, 'Second Pack');
  await s.fix.apply(s.id, { token: p.token });
  assert.equal(index(s)['mods/lib-2.0.jar'].fromPack2, true);
});

test('the fix: a review that no longer matches the mods folder changes nothing', async () => {
  const s = await setup();
  const p = await s.fix.plan(s.id);
  fs.writeFileSync(path.join(s.mods, 'new.jar'), neoJar('newcomer', '1'));
  const before = listing(s.mods);
  await assert.rejects(s.fix.apply(s.id, { token: p.token }), /changed since the review/);
  assert.deepEqual(listing(s.mods), before);
});

const withClasses = (jar, classes) => { const zip = new AdmZip(jar); for (const [name, parts] of Object.entries(classes)) zip.addFile(`${name}.class`, classFile(name, Array.isArray(parts) ? { names: parts } : parts)); return zip.toBuffer(); };

test('the fix: a mod that names a class the new library dropped gets a matching version, whatever its range says', async () => {
  const jars = {
    'core-2.jar': withClasses(neoJar('core', '2.0'), { 'net/ex/core/Api': [] }),
    'pack-2.jar': withClasses(neoJar('backpack', '2.0', [['core', '[1,)']]), { 'net/ex/pack/Main': ['net/ex/core/Api'] }),
  };
  const version = (project, id, number, file) => ({
    id, project_id: project, version_number: number, version_type: 'release', date_published: `2026-0${number[0]}-01T00:00:00Z`, game_versions: ['1.21.1'], loaders: ['neoforge'], dependencies: [],
    files: [{ url: `https://cdn.modrinth.com/${file}`, filename: file, hashes: { sha1: sha1(jars[file]) }, size: jars[file].length, primary: true }],
  });
  const ctx = await makeCtx([
    ['GET', /\/project\/CORE\/version/, () => ({ json: [version('CORE', 'c2', '2.0', 'core-2.jar')] })],
    ['GET', /\/project\/PACK\/version/, () => ({ json: [version('PACK', 'p2', '2.0', 'pack-2.jar')] })],
    ['GET', /cdn\.modrinth\.com/, (url) => ({ body: jars[url.split('/').pop()] })],
  ]);
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const packs = new PackLink(ctx, instances, content, new Modpacks(ctx, instances, content, sources), sources);
  const fix = new DepFix(ctx, instances, content, sources, packs);
  const inst = await instances.create({ name: 'Companion', mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.265' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  fs.mkdirSync(mods, { recursive: true });
  fs.writeFileSync(path.join(mods, 'core-1.jar'), withClasses(neoJar('core', '1.0'), { 'net/ex/core/Api': [], 'net/ex/core/Old': [] }));
  fs.writeFileSync(path.join(mods, 'pack-1.jar'), withClasses(neoJar('backpack', '1.0', [['core', '[1,)']]), { 'net/ex/pack/Main': ['net/ex/core/Old'] }));
  fs.writeFileSync(path.join(mods, 'storage.jar'), neoJar('storage', '1.0', [['core', '[2,)']]));
  await instances.listContent(inst.id, 'mod');
  await instances.withIndex(inst.id, (idx) => {
    Object.assign(idx.files['mods/core-1.jar'], { source: 'modrinth', projectId: 'CORE', versionId: 'c1' });
    Object.assign(idx.files['mods/pack-1.jar'], { source: 'modrinth', projectId: 'PACK', versionId: 'p1' });
  });
  const p = await fix.plan(inst.id);
  assert.deepEqual(p.changes.map((c) => [c.from, c.to]), [['1.0', '2.0'], ['1.0', '2.0']]);
  assert.match(p.changes[1].why[0], /uses parts of Core/);
  await fix.apply(inst.id, { token: p.token });
  assert.deepEqual(fs.readdirSync(mods).sort(), ['core-2.jar', 'pack-2.jar', 'storage.jar']);
});

// ---- what the code uses: methods, fields and classes that aren't there ------------------------------

/** An instance with the given jars; `site`: project id -> [[versionId, number, fileName]] (newest first). */
async function codeSetup(installed, { site = {}, jars = {}, projects = {}, name = 'Code' } = {}) {
  const all = { ...installed, ...jars };
  const version = (project, [id, number, file], i) => ({
    id, project_id: project, version_number: number, version_type: 'release', date_published: `2026-0${9 - i}-01T00:00:00Z`, game_versions: ['1.21.1'], loaders: ['neoforge'], dependencies: [],
    files: [{ url: `https://cdn.modrinth.com/${file}`, filename: file, hashes: { sha1: sha1(all[file]) }, size: all[file].length, primary: true }],
  });
  const ctx = await makeCtx([
    ...Object.entries(site).map(([project, versions]) => ['GET', new RegExp(`/project/${project}/version`), () => ({ json: versions.map((v, i) => version(project, v, i)) })]),
    ['GET', /cdn\.modrinth\.com/, (url) => ({ body: all[url.split('/').pop()] })],
  ]);
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const packs = new PackLink(ctx, instances, content, new Modpacks(ctx, instances, content, sources), sources);
  const fix = new DepFix(ctx, instances, content, sources, packs);
  const inst = await instances.create({ name, mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.265' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  fs.mkdirSync(mods, { recursive: true });
  for (const [file, buf] of Object.entries(installed)) fs.writeFileSync(path.join(mods, file), buf);
  await instances.listContent(inst.id, 'mod');
  await instances.withIndex(inst.id, (idx) => { for (const [file, extra] of Object.entries(projects)) Object.assign(idx.files[`mods/${file}`], extra); });
  return { ctx, instances, content, packs, fix, id: inst.id, mods };
}

const API = 'net/ex/bags/Api';
const bags = (version, members) => withClasses(neoJar('bags', version), { [API]: { members } });
/** A mod whose code calls or reads `uses` ([[class, member]]). */
const user = (modId, version, uses, deps = [['bags', '[1,)']]) => withClasses(neoJar(modId, version, deps), { [`net/ex/${modId}/Main`]: { uses } });

/** Bags 1.0 -> 2.0 is forced by Needy; Bags 2.0 has no run() and no COUNT any more. */
const swapCase = (extra = {}) => ({
  'bags-1.jar': bags('1.0', ['run()V', 'COUNT:I', 'open()V']),
  'needy.jar': neoJar('needy', '1.0', [['bags', '[2,)']]),
  ...extra,
});
const bagsSite = { BAGS: [['b2', '2.0', 'bags-2.jar']] };
const bagsProject = { 'bags-1.jar': { source: 'modrinth', projectId: 'BAGS', versionId: 'b1', title: 'Bags' } };

test('swapped library: a method that is gone gets a version of the mod that calls what is there', async () => {
  const s = await codeSetup(swapCase({ 'index-1.jar': user('index', '1.0', [[API, 'run()V']]) }), {
    site: { ...bagsSite, INDEX: [['i2', '2.0', 'index-2.jar']] },
    jars: { 'bags-2.jar': bags('2.0', ['open()V']), 'index-2.jar': user('index', '2.0', [[API, 'open()V']]) },
    projects: { ...bagsProject, 'index-1.jar': { source: 'modrinth', projectId: 'INDEX', versionId: 'i1', title: 'Index' } },
  });
  const p = await s.fix.plan(s.id);
  assert.deepEqual(p.changes.map((c) => [c.title, c.from, c.to]), [['Bags', '1.0', '2.0'], ['Index', '1.0', '2.0']]);
  assert.match(p.changes[1].why[0], /uses parts of Bags that 2\.0 no longer has \(Api\.run\)/);
  assert.deepEqual(p.choices, []);
});

test('swapped library: a field that is gone, and no version of the mod fits: it can be turned off', async () => {
  const s = await codeSetup(swapCase({ 'counter.jar': user('counter', '1.0', [[API, 'COUNT:I']], []) }), { // declares nothing about Bags
    site: bagsSite, jars: { 'bags-2.jar': bags('2.0', ['run()V', 'open()V']) }, projects: bagsProject,
  });
  assert.deepEqual((await s.fix.check(s.id)).risks, [], 'nothing is missing before the swap');
  const p = await s.fix.plan(s.id);
  assert.equal(p.choices.length, 1);
  assert.deepEqual([p.choices[0].kind, p.choices[0].uses, p.choices[0].options.map((o) => o.title)], ['code', [], ['Counter']]);
  assert.match(p.choices[0].texts[0], /Counter 1\.0 uses parts of Bags that 2\.0 no longer has \(Api\.COUNT\)/);
  const r = await s.fix.apply(s.id, { token: p.token, off: [p.choices[0].options[0].rel] });
  assert.deepEqual(r.remaining, []);
  assert.ok(fs.existsSync(path.join(s.mods, 'counter.jar.disabled')));
});

test('what a loader problem already says is not repeated as a warning', async () => {
  const s = await codeSetup({ 'bags-1.jar': bags('1.0', ['open()V']), 'index.jar': user('index', '2.0', [[API, 'sort()V']], [['bags', '[2,)']]) });
  const c = await s.fix.check(s.id);
  assert.deepEqual([c.problems.length, c.risks], [1, []]);
});

test('code that is fine: inherited, the game\'s, added by a mixin, optional compat, data generators, other mods\' packages', async () => {
  const lib = withClasses(neoJar('bags', '1.0'), {
    'net/ex/bags/Base': { members: ['base()V', 'SHARED:I'] },
    [API]: { superName: 'net/ex/bags/Base', members: ['<init>()V'] },
    'net/ex/bags/Screen': { superName: 'net/minecraft/client/gui/screens/Screen' },
    'net/ex/bags/Target': {},
    'net/ex/bags/compat/Placeholder': {},
  });
  const fine = withClasses(neoJar('friend', '1.0'), {
    'net/ex/friend/Main': { uses: [[API, 'base()V'], [API, 'SHARED:I'], [API, '<init>()V'], [API, 'toString()Ljava/lang/String;'], ['net/ex/bags/Screen', 'render()V'], ['net/ex/bags/Target', 'extra()V'],
      ['net/ex/bags/Target', 'hashCode()I'], ['dev/ex/otherlib/Thing', 'go()V']], names: ['net/ex/bags/Gone'] },
    'net/ex/friend/mixin/TargetMixin': { mixin: ['net/ex/bags/Target'], members: ['extra()V'] },
    'net/ex/friend/mixin/OldMixin': { mixin: ['net/ex/bags/Removed'], uses: [[API, 'removed()V']] },
    'net/ex/friend/datagen/Books': { uses: [['net/ex/bags/Pages', 'write()V']] },
    'net/ex/friend/data/TagProvider': { uses: [[API, 'tags()V']] },
    'net/ex/friend/fabric/Entry': { uses: [[API, 'fabricOnly(Lnet/minecraft/class_1;)V']], names: ['net/minecraft/class_1'] },
  });
  const s = await codeSetup({ 'bags.jar': lib, 'friend.jar': fine });
  assert.deepEqual((await s.fix.check(s.id)).risks, []);
});

/** Obx names a class the installed Emfx doesn't have; both are just there, nothing is swapped. */
const emfx = (version, classes) => withClasses(neoJar('emfx', version), Object.fromEntries(classes.map((c) => [`net/ex/emfx/anim/${c}`, { members: ['rest()V'] }])));
const obx = () => withClasses(neoJar('obx', '1.1'), { 'net/ex/obx/compat/EmfxCompat': { uses: [['net/ex/emfx/anim/Context', 'rest()V']] } });

test('any mod: a class that is missing from another mod is found, the pack\'s own copy is offered, and a warning can be waved through', async () => {
  const s = await codeSetup({ 'obx.jar': obx(), 'emfx-3.jar': emfx('3.0', ['Other']) }, {
    projects: { 'emfx-3.jar': { source: 'modrinth', projectId: 'EMFX', versionId: 'e3', title: 'Emfx' } }, jars: { 'emfx-2.jar': emfx('2.0', ['Other', 'Context']) }, site: { EMFX: [] },
  });
  await s.instances.update(s.id, { pack: { source: 'modrinth', projectId: 'MAIN', versionId: 'm1', name: 'Main Pack' }, pack2: { source: 'modrinth', projectId: 'SECOND', versionId: 's1', name: 'Second Pack' } });
  const old = emfx('2.0', ['Other', 'Context']);
  fs.writeFileSync(path.join(s.ctx.paths.root, 'old.jar'), old);
  const record = { format: 'mrpack', mcVersion: '1.21.1', config: [], files: [{ rel: 'mods/emfx-2.jar', type: 'mod', source: 'modrinth', projectId: 'EMFX', versionId: 'e2', versionName: '2.0', sha1: sha1(old), urls: ['https://cdn.modrinth.com/emfx-2.jar'] }] };
  await s.packs.saveRecord(s.id, { source: 'modrinth', projectId: 'SECOND', versionId: 's1', name: 'Second Pack' }, record, 'pack2');
  fs.mkdirSync(path.join(s.ctx.paths.cache, 'depfix'), { recursive: true });
  fs.writeFileSync(path.join(s.ctx.paths.cache, 'depfix', `${sha1(old)}.jar`), old); // already downloaded: the very bytes the record names

  const first = await s.fix.check(s.id);
  assert.deepEqual([first.problems, first.risks.map((r) => [r.kind, r.accepted])], [[], [['code', false]]]);
  assert.match(first.risks[0].text, /^Obx 1\.1 uses something Emfx 3\.0 doesn't have \(Context\)\. The game can crash\.$/);
  await s.fix.accept(s.id, [first.risks[0].key]);
  assert.equal((await s.fix.check(s.id)).risks[0].accepted, true);

  const p = await s.fix.plan(s.id);
  assert.deepEqual([p.changes, p.choices.length, p.choices[0].options.map((o) => o.title)], [[], 1, ['Obx']], 'nothing changes unless picked');
  assert.deepEqual(p.choices[0].uses.map((u) => [u.title, u.from, u.to, u.via]), [['Emfx', '3.0', '2.0', 'Second Pack']]);
  const r = await s.fix.apply(s.id, { token: p.token, use: [p.choices[0].uses[0].id] });
  assert.deepEqual([r.remaining, fs.readdirSync(s.mods).sort()], [[], ['emfx-2.jar', 'obx.jar']]);
  await s.packs.undo(s.id, r.backup);
  assert.deepEqual(fs.readdirSync(s.mods).sort(), ['emfx-3.jar', 'obx.jar']);
});

test('any mod: a newer version that has everything is suggested, an old one that merely never asked is not', async () => {
  const quiet = (version) => withClasses(neoJar('obx', version), { 'net/ex/obx/Main': {} });
  const run = async (versions) => {
    const s = await codeSetup({ 'obx.jar': obx(), 'emfx.jar': emfx('3.0', ['Other']) }, {
      site: { OBX: versions }, jars: { 'obx-0.1.jar': quiet('0.1'), 'obx-1.2.jar': quiet('1.2') },
      projects: { 'obx.jar': { source: 'modrinth', projectId: 'OBX', versionId: 'o11', title: 'Obx' } },
    });
    return (await s.fix.plan(s.id)).choices[0];
  };
  assert.deepEqual((await run([['o01', '0.1', 'obx-0.1.jar']])).uses, []);
  assert.deepEqual((await run([['o12', '1.2', 'obx-1.2.jar'], ['o01', '0.1', 'obx-0.1.jar']])).uses.map((u) => [u.title, u.from, u.to]), [['Obx', '1.1', '1.2']]);
});

test('any mod: nothing is said about two files a linked pack ships together', async () => {
  const files = { 'obx.jar': obx(), 'emfx.jar': emfx('3.0', ['Other']) };
  const s = await codeSetup(files);
  assert.equal((await s.fix.check(s.id)).risks.length, 1);
  const pack = { source: 'modrinth', projectId: 'MAIN', versionId: 'm1', name: 'Main Pack' };
  await s.instances.update(s.id, { pack });
  await s.packs.saveRecord(s.id, pack, { format: 'mrpack', mcVersion: '1.21.1', config: [], files: Object.entries(files).map(([n, b]) => ({ rel: `mods/${n}`, type: 'mod', sha1: sha1(b), urls: [] })) }, 'pack');
  assert.deepEqual((await s.fix.check(s.id)).risks, []);
});

// ---- remembered choices ----------------------------------------------------------------------------

const asked = async (s) => (await s.fix.check(s.id)).risks.filter((r) => !r.accepted).length;

/** Two warnings that have nothing to do with each other: Obx → Emfx and Counter → Bags. */
const twoWarnings = () => codeSetup({ 'obx.jar': obx(), 'emfx.jar': emfx('3.0', ['Other']), 'bags.jar': bags('1.0', ['open()V']), 'counter.jar': user('counter', '1.0', [[API, 'COUNT:I']]) });

test('"Leave it for now" is remembered for that instance, and only that warning stops being asked about', async () => {
  const s = await twoWarnings();
  const p = await s.fix.plan(s.id);
  assert.deepEqual(p.choices.map((c) => [c.kind, c.left]), [['code', false], ['code', false]]);
  const mine = p.choices.find((c) => c.texts[0].startsWith('Obx'));
  const r = await s.fix.leave(s.id, { token: p.token, leave: [mine.id] });
  assert.equal(r.left.length, 1);
  assert.match(r.left[0], /^Obx 1\.1 uses something Emfx 3\.0/);

  const c = await s.fix.check(s.id);
  assert.deepEqual(c.risks.map((x) => [x.text.split(' ')[0], x.accepted]).sort(), [['Counter', false], ['Obx', true]]);
  assert.deepEqual(c.remembered.map((x) => [x.how, x.text, x.at > 0]), [['leave', r.left[0], true]]);
  assert.deepEqual(fs.readdirSync(s.mods).sort(), ['bags.jar', 'counter.jar', 'emfx.jar', 'obx.jar'], 'nothing was changed');
  const again = await s.fix.plan(s.id);
  assert.deepEqual(again.choices.map((x) => [x.texts[0].split(' ')[0], x.left]).sort(), [['Counter', false], ['Obx', true]]);
  assert.equal(again.remembered.length, 1);

  const other = await s.instances.create({ name: 'Other', mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.265' } });
  const dir = path.join(s.instances.gameDir(other.id), 'mods');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['obx.jar', 'emfx.jar']) fs.copyFileSync(path.join(s.mods, f), path.join(dir, f));
  assert.deepEqual((await s.fix.check(other.id)).risks.map((x) => x.accepted), [false], 'another instance with the same files is still asked');
});

test('a remembered warning is asked about again when a mod in it is updated, removed or added back; other mods do not matter', async () => {
  const s = await codeSetup({ 'obx.jar': obx(), 'emfx.jar': emfx('3.0', ['Other']) });
  const leave = async () => {
    const p = await s.fix.plan(s.id);
    await s.fix.leave(s.id, { token: p.token, leave: p.choices.map((c) => c.id) });
    assert.equal(await asked(s), 0);
  };
  const emfxFile = path.join(s.mods, 'emfx.jar');
  await leave();
  fs.writeFileSync(path.join(s.mods, 'extra.jar'), neoJar('extra', '1.0'));
  assert.equal(await asked(s), 0, 'a mod that has nothing to do with it');

  fs.writeFileSync(emfxFile, emfx('3.1', ['Other', 'More'])); // updated
  assert.equal(await asked(s), 1);
  fs.writeFileSync(emfxFile, emfx('3.0', ['Other']));
  assert.equal(await asked(s), 1, 'the choice about the earlier version was dropped, not kept for later');

  await leave();
  fs.renameSync(emfxFile, `${emfxFile}.disabled`); // switched off (the same as removed, as far as the game goes)
  assert.deepEqual((await s.fix.check(s.id)).remembered, []);
  fs.renameSync(`${emfxFile}.disabled`, emfxFile);
  assert.equal(await asked(s), 1);

  await leave();
  fs.writeFileSync(path.join(s.mods, 'obx.jar'), withClasses(neoJar('obx', '1.2'), { 'net/ex/obx/compat/EmfxCompat': { uses: [['net/ex/emfx/anim/Context', 'rest()V']] } })); // the other side
  assert.equal(await asked(s), 1);
});

test('remembered choices can be reset, one or all, and "Start anyway" is listed with them', async () => {
  const s = await twoWarnings();
  const [a, b] = (await s.fix.check(s.id)).risks.map((r) => r.key);
  await s.fix.accept(s.id, [a]);
  const p = await s.fix.plan(s.id);
  await s.fix.leave(s.id, { token: p.token, leave: p.choices.filter((c) => c.keys.includes(b)).map((c) => c.id) });
  assert.deepEqual((await s.fix.check(s.id)).remembered.map((r) => [r.key, r.how]), [[a, 'start'], [b, 'leave']]);
  await s.fix.forget(s.id, [a]);
  assert.deepEqual((await s.fix.check(s.id)).remembered.map((r) => r.key), [b]);
  await s.fix.accept(s.id, [a]);
  await s.fix.forget(s.id);
  assert.deepEqual([(await s.fix.check(s.id)).remembered, await asked(s)], [[], 2]);
});

test('"Leave it for now" next to a change is remembered once the change is made; Cancel or a stale review remember nothing', async () => {
  const s = await twoWarnings();
  const p = await s.fix.plan(s.id);
  assert.equal(await asked(s), 2, 'looking at the review decides nothing');
  const [first, second] = p.choices;
  await assert.rejects(s.fix.leave(s.id, { token: 'old', leave: [first.id] }), /out of date/);
  await assert.rejects(s.fix.leave(s.id, { token: p.token, leave: ['code:nope'] }), /out of date/);
  await assert.rejects(s.fix.leave(s.id, { token: p.token, leave: [] }), /no warning to remember/);
  assert.equal(await asked(s), 2);
  const r = await s.fix.apply(s.id, { token: p.token, off: [first.options[0].rel], leave: [second.id] });
  assert.deepEqual([r.left.length, r.remaining, await asked(s)], [1, [], 0]);
  assert.equal((await s.fix.check(s.id)).remembered.length, 1);
});

test('what stops the game from starting is never remembered', async () => {
  const s = await codeSetup({ 'needy.jar': neoJar('needy', '1.0', [['gone', '[1,)']]) });
  const p = await s.fix.plan(s.id);
  assert.deepEqual(p.choices.map((c) => [c.kind, c.left]), [['unsolved', false]]);
  await assert.rejects(s.fix.leave(s.id, { token: p.token, leave: [p.choices[0].id] }), /no warning to remember/);
  assert.equal((await s.fix.check(s.id)).problems.length, 1);
});

test('warnings waved through by an earlier build (only the keys were saved) are still honoured', async () => {
  const s = await codeSetup({ 'obx.jar': obx(), 'emfx.jar': emfx('3.0', ['Other']) });
  const [{ key }] = (await s.fix.check(s.id)).risks;
  fs.writeFileSync(s.fix.choicesFile(s.id), JSON.stringify({ accepted: [key, 'gone|long-ago'] }));
  const c = await s.fix.check(s.id);
  assert.deepEqual([c.risks[0].accepted, c.remembered.map((r) => [r.key, r.how])], [true, [[key, 'start']]]);
});

// ---- Junction's own knowledge ----------------------------------------------------------------------

test('Iris and Sodium: Iris says nothing, Junction knows which line goes with which', async () => {
  const there = (iris, sodium, deps = []) => files(neoJar('iris', iris, deps), neoJar('sodium', sodium));
  const wrong = checkMods(there('1.8.12+mc1.21.1', '0.8.13+mc1.21.1'), env);
  assert.deepEqual(wrong.map(problemText), ['Iris needs Sodium version 0.6.x, but 0.8.13+mc1.21.1 is installed. Junction knows this; Iris doesn\'t say it itself.']);
  assert.deepEqual(checkMods(there('1.8.12+mc1.21.1', '0.6.13+mc1.21.1'), env), []);
  assert.deepEqual(checkMods(there('1.8.14-beta.1+mc1.21.1', '0.8.13+mc1.21.1'), env), []);
  assert.deepEqual(checkMods(there('1.8.12+mc1.21.1', '0.8.13+mc1.21.1', [['sodium', '[0.8,)']]), env), [], 'a mod that says it itself is believed');

  const s = await codeSetup({ 'iris.jar': neoJar('iris', '1.8.14-beta.1+mc1.21.1'), 'sodium.jar': neoJar('sodium', '0.8.13+mc1.21.1') });
  const c = await s.fix.check(s.id);
  assert.deepEqual([c.problems, c.risks], [[], []], 'the pair Iris lists is left alone');
});

test('a jar that lists the same file twice is still read (Java accepts it)', () => {
  const zip = new AdmZip(neoJar('doubled', '3.1'));
  zip.addFile('META-INF/LICENSE.aaa', Buffer.from('one'));
  zip.addFile('META-INF/LICENSE.bbb', Buffer.from('two'));
  const bytes = Buffer.from(zip.toBuffer().toString('latin1').replaceAll('LICENSE.bbb', 'LICENSE.aaa'), 'latin1');
  assert.throws(() => new AdmZip(bytes).getEntries(), 'the zip library refuses it');
  assert.deepEqual(readJar(bytes).neoforge.map((m) => [m.modId, m.version]), [['doubled', '3.1']]);
});
