'use strict';
// Jars made for another loader (a NeoForge jar in a Fabric instance: Fabric skips it, "Found 1 non-fabric mod"), and the
// check before Play grouping a missing mod into one line ("Fabric API is turned off. 4 mods need it.").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { Instances } = require('../src/core/instances');
const { DepFix } = require('../src/core/content/depfix');
const { makeCtx, fabricJar, forgeJar } = require('./helpers');
const { openPage } = require('./fakedom');

/** A jar for both Fabric and NeoForge (one file, two loaders: never flagged). */
function bothJar(id) {
  const zip = new AdmZip(fabricJar(id, id));
  zip.addFile('META-INF/neoforge.mods.toml', Buffer.from(`modLoader="javafml"\nlicense="MIT"\n[[mods]]\nmodId="${id}"\nversion="1.0"\n`));
  return zip.toBuffer();
}

async function instanceWith(loader, jars, mc = '1.21.1') {
  const ctx = await makeCtx();
  const instances = new Instances(ctx);
  const inst = await instances.create({ name: `${loader} test`, mcVersion: mc, loader: { type: loader, version: '1.0' } });
  const dir = path.join(instances.gameDir(inst.id), 'mods');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, buf] of Object.entries(jars)) fs.writeFileSync(path.join(dir, name), buf);
  return { instances, inst, dir, fix: new DepFix(ctx, instances, null, null, null) };
}

test('a NeoForge jar in a Fabric instance is flagged; Fabric jars, two-loader jars and switched-off jars are not', async () => {
  const { fix, inst } = await instanceWith('fabric', {
    'sodium.jar': fabricJar('sodium', 'Sodium'),
    'c2me-neoforge.jar': forgeJar('c2me', 'C2ME', '0.3.0', true),
    'both.jar': bothJar('both'),
    'old-neo.jar.disabled': forgeJar('oldneo', 'Old Neo', '1.0', true),
  });
  assert.deepEqual(await fix.misfits(inst.id), [{ file: 'mods/c2me-neoforge.jar', loaders: ['neoforge'], text: "Made for NeoForge, Fabric won't load it" }]);
});

test('a Fabric jar on NeoForge is flagged, unless Sinytra Connector is there to load it', async () => {
  const without = await instanceWith('neoforge', { 'fabricmod.jar': fabricJar('fabricmod', 'Fabric Mod') });
  assert.deepEqual((await without.fix.misfits(without.inst.id)).map((m) => m.text), ["Made for Fabric, NeoForge won't load it"]);
  const withConnector = await instanceWith('neoforge', { 'fabricmod.jar': fabricJar('fabricmod', 'Fabric Mod'), 'connector-2.0.jar': forgeJar('connector', 'Connector', '2.0', true) });
  assert.deepEqual(await withConnector.fix.misfits(withConnector.inst.id), []);
  const quilt = await instanceWith('quilt', { 'fabricmod.jar': fabricJar('fabricmod', 'Fabric Mod') });
  assert.deepEqual(await quilt.fix.misfits(quilt.inst.id), [], 'Quilt loads Fabric mods');
});

test('the Mods list says "Made for NeoForge, Fabric won\'t load it" and offers Turn off and Remove', async () => {
  const items = [
    { file: 'mods/sodium.jar', fileName: 'sodium.jar', enabled: true, source: 'modrinth', projectId: 'S', title: 'Sodium', versionName: '0.6', layer: 'mine', modId: 'sodium' },
    // The Fabric C2ME: listContent calls it a duplicate of the NeoForge jar (same mod id), which Fabric never loads.
    { file: 'mods/c2me-fabric.jar', fileName: 'c2me-fabric.jar', enabled: true, source: 'modrinth', projectId: 'C', title: 'C2ME (Fabric)', versionName: '0.3.0', layer: 'mine', modId: 'c2me', duplicateOf: 'c2me-neoforge.jar' },
    { file: 'mods/c2me-neoforge.jar', fileName: 'c2me-neoforge.jar', enabled: true, source: 'local', projectId: null, title: 'C2ME', versionName: '0.3.0', layer: 'mine', modId: 'c2me' },
  ];
  const asked = [];
  const handlers = {
    'content:list': () => items,
    'deps:misfits': () => [{ file: 'mods/c2me-neoforge.jar', loaders: ['neoforge'], text: "Made for NeoForge, Fabric won't load it" }],
    'content:toggleMany': () => ({}),
  };
  const page = openPage(['helpers.js', 'dialogs.js', 'content.js'], {
    call: async (channel, ...args) => { asked.push([channel, ...args]); return JSON.parse(JSON.stringify((await handlers[channel]?.(...args)) ?? null)); },
    globals: { state: { settings: {} }, stale: () => false, renderToken: 1, go() {}, refreshRemovedBanner() {}, packUi: { info: new Map() }, convertBanner: () => null, updateReviewDialog() {}, projectDialog() {}, matchMedia: () => ({ matches: false }) },
  });
  page.run(`renderContentTab(${JSON.stringify({ id: 'i1', name: 'Fab', loader: { type: 'fabric' }, mcVersion: '26.4.1' })}, 'mod', document.querySelector('#view'), 1)`);
  await page.settle();
  const notice = page.all('.misfit-notice')[0];
  assert.ok(notice, 'a notice above the list');
  assert.match(notice.textContent, /C2ME: Made for NeoForge, Fabric won't load it\./);
  assert.ok(page.all('.badge').some((b) => b.textContent === 'Made for NeoForge'), 'and a badge on its row');
  assert.ok(notice.querySelectorAll('button').some((b) => b.textContent === 'Remove'));
  assert.ok(!page.all('.badge').some((b) => b.textContent === 'Duplicate'), 'a jar the loader skips is no duplicate');
  assert.doesNotMatch(page.text(), /duplicate mod found/);
  await notice.querySelectorAll('button').find((b) => b.textContent === 'Turn off').click();
  await page.settle();
  assert.deepEqual(asked.find((a) => a[0] === 'content:toggleMany'), ['content:toggleMany', 'i1', ['mods/c2me-neoforge.jar'], false]);
});

test('before Play: a missing mod is one line ("Fabric API is turned off. 4 mods need it."), Fabric API\'s modules folded in', async () => {
  const needs = (id, dep) => fabricJar(id, id[0].toUpperCase() + id.slice(1), '1.0', { depends: { [dep]: '*' } });
  const { fix, inst } = await instanceWith('fabric', {
    'almanac.jar': needs('almanac', 'fabric-api'),
    'controlling.jar': needs('controlling', 'fabric-api'),
    'mousetweaks.jar': needs('mousetweaks', 'fabric-api'),
    'lambdynlights.jar': needs('lambdynlights', 'fabric-resource-conditions-api-v1'),
    'fabric-api.jar.disabled': fabricJar('fabric-api', 'Fabric API', '0.170.0'),
    'lonely.jar': needs('lonely', 'tcdcommons'),
  });
  const r = await fix.check(inst.id);
  const fabric = r.problems.filter((p) => p.missing?.id === 'fabric-api');
  assert.equal(fabric.length, 4);
  assert.ok(fabric.every((p) => p.missing.name === 'Fabric API' && p.missing.off), 'named, and known to be switched off');
  assert.ok(fabric.every((p) => /needs Fabric API/.test(p.text)), 'no raw IDs in the sentences');

  const page = openPage(['helpers.js', 'dialogs.js', 'depfix.js'], {
    call: async (channel) => { if (channel === 'deps:check') return JSON.parse(JSON.stringify(r)); throw new Error(`asked for ${channel}`); },
    globals: { state: { settings: {} }, go() {}, matchMedia: () => ({ matches: false }) },
  });
  page.run(`modsCheckBeforePlay({ id: '${inst.id}', name: 'Fab' })`);
  await page.settle();
  const lines = page.all('.modfix-lines li').map((li) => li.textContent);
  assert.equal(lines.length, 2, 'one line for Fabric API, one for the mod only one mod needs');
  assert.match(lines.find((l) => /Fabric API/.test(l)), /^Fabric API is turned off\. 4 mods need it\.Which modsAlmanac, Controlling, Lambdynlights, Mousetweaks$/);
  assert.match(lines.find((l) => /tcdcommons/.test(l)), /^Lonely needs tcdcommons/, 'a single one keeps the loader\'s own sentence');
});
