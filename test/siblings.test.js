'use strict';
// A mod published as one project per loader ("c2me-fabric" / "c2me-neoforge"): the same author's edition is used when the
// template's own project has nothing for the new loader, only when the owner IDs match, never on name alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeCtx, sha1, sha512, fabricJar } = require('./helpers');
const { Instances } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { Templates } = require('../src/core/content/templates');
const { acceptSibling, namesMatch, ownersMatch, nameWords, findSibling, isModMenu } = require('../src/core/content/siblings');

const API = 'https://api.modrinth.com/v2';
const MC = '26.4.1';

// ---- the pure matching rule --------------------------------------------------------------------------------------------

const fab = { id: 'VSNURh3q', title: 'Concurrent Chunk Management Engine (Fabric)', slug: 'c2me-fabric', owners: ['mr-user:ishland'] };
const neo = { id: 'COlSi5iR', title: 'Concurrent Chunk Management Engine (NeoForge)', slug: 'c2me-neoforge', owners: ['mr-user:ishland'] };

test('siblings: c2me-fabric and c2me-neoforge with the same owner ID are the same mod', () => {
  assert.equal(acceptSibling(fab, neo, true), true);
  assert.equal(acceptSibling(fab, { ...neo, owners: ['mr-user:ishland', 'mr-org:caffeine'] }, true), true, 'the owner, also in an organization');
  assert.equal(acceptSibling(fab, { ...neo, owners: ['mr-org:caffeine'] }, true), false);
  assert.equal(acceptSibling({ ...fab, owners: ['mr-org:caffeine'] }, { ...neo, owners: ['mr-org:caffeine'] }, true), true, 'same organization');
});

test('siblings: same name but a different owner ID (a lookalike upload) is never used', () => {
  assert.equal(acceptSibling(fab, { ...neo, id: 'FAKE01', owners: ['mr-user:copycat'] }, true), false);
  // a display name that looks like the owner's means nothing: only IDs are compared
  assert.equal(acceptSibling(fab, { ...neo, id: 'FAKE01', owners: ['mr-user:Ishland'] }, true), false);
});

test('siblings: same owner but an unrelated name is not a sibling', () => {
  assert.equal(acceptSibling(fab, { id: 'OTHER1', title: 'Async Path Finding (NeoForge)', slug: 'async-neoforge', owners: ['mr-user:ishland'] }, true), false);
  assert.equal(acceptSibling(fab, { id: 'OTHER2', title: 'C2ME Extras (NeoForge)', slug: 'c2me-extras-neoforge', owners: ['mr-user:ishland'] }, true), false);
});

test('siblings: owner IDs that could not be fetched mean no swap', () => {
  assert.equal(acceptSibling({ ...fab, owners: null }, neo, true), false);
  assert.equal(acceptSibling(fab, { ...neo, owners: null }, true), false);
  assert.equal(acceptSibling(fab, { ...neo, owners: [] }, true), false, 'an empty team says nothing about the owner');
  assert.equal(ownersMatch(null, null), false);
});

test('siblings: also needs a version for the target, and is never the same project', () => {
  assert.equal(acceptSibling(fab, neo, false), false);
  assert.equal(acceptSibling(fab, { ...fab }, true), false);
});

test('siblings: loader words are taken out of names and slugs', () => {
  assert.deepEqual(nameWords('Concurrent Chunk Management Engine (Fabric)'), ['concurrent', 'chunk', 'management', 'engine']);
  assert.deepEqual(nameWords('c2me-neoforge'), ['c2me']);
  assert.deepEqual(nameWords('Sodium for Neo Forge'), ['sodium']);
  assert.ok(namesMatch({ slug: 'cool-mod-fabric' }, { slug: 'cool-mod-forge' }));
  assert.ok(namesMatch({ title: 'Cool Mod [Quilt]' }, { title: 'Cool Mod - NeoForge Edition' }));
  assert.ok(!namesMatch({ title: 'Fabric' }, { title: 'Forge' }), 'nothing left to compare');
  assert.ok(!namesMatch({ title: 'Cool Mod (Fabric)' }, { title: 'Cool Mod Plus (NeoForge)' }));
  assert.ok(isModMenu({ title: 'Mod Menu' }) && isModMenu({ modId: 'modmenu' }) && !isModMenu({ title: 'Mod Menu Badges Lib' }));
});

// ---- findSibling against fake sites ------------------------------------------------------------------------------------

function fakeContent({ members = {}, orgs = {}, hits = [], versions = {}, failMembers = false } = {}) {
  const asked = [];
  const projects = Object.fromEntries([fab, neo, ...hits].map((p) => [p.id, p]));
  const modrinth = {
    async project(id) { return { ...projects[id], organization: orgs[id] || null }; },
    async ownerUserIds(id) { asked.push(id); if (failMembers) throw new Error('offline'); return members[id] || []; },
    async search() { return { hits }; },
  };
  return {
    asked,
    sources: { modrinth },
    projectInfo: (s, id) => modrinth.project(id),
    compatibleVersions: async (s, id) => versions[id] || [],
  };
}
const v1 = { id: 'nv1', versionNumber: '0.3.0', releaseType: 'release', date: '2026-11-01', files: [{ url: 'https://cdn.modrinth.com/x.jar', filename: 'x.jar', primary: true }] };
const target = { mcVersion: MC, loader: { type: 'neoforge' } };

test('findSibling: skips a lookalike, takes the same owner\'s edition', async () => {
  const fake = { id: 'FAKE01', title: neo.title, slug: 'c2me-neo' };
  const c = fakeContent({ hits: [fake, neo], members: { VSNURh3q: ['u-ishland'], FAKE01: ['u-copycat'], COlSi5iR: ['u-ishland'] }, versions: { FAKE01: [v1], COlSi5iR: [v1] } });
  const r = await findSibling(c, { source: 'modrinth', projectId: 'VSNURh3q' }, target);
  assert.equal(r.project.id, 'COlSi5iR');
  assert.equal(r.version.id, 'nv1');
  const only = fakeContent({ hits: [fake], members: { VSNURh3q: ['u-ishland'], FAKE01: ['u-copycat'] }, versions: { FAKE01: [v1] } });
  assert.equal(await findSibling(only, { source: 'modrinth', projectId: 'VSNURh3q' }, target), null, 'a lookalike alone is never used');
});

test('findSibling: owners that can\'t be fetched, or a sibling without a version, mean no swap', async () => {
  const c = fakeContent({ hits: [neo], failMembers: true, versions: { COlSi5iR: [v1] } });
  assert.equal(await findSibling(c, { source: 'modrinth', projectId: 'VSNURh3q' }, target), null);
  const noVersion = fakeContent({ hits: [neo], members: { VSNURh3q: ['u-ishland'], COlSi5iR: ['u-ishland'] } });
  assert.equal(await findSibling(noVersion, { source: 'modrinth', projectId: 'VSNURh3q' }, target), null);
  const vanilla = await findSibling(fakeContent(), { source: 'modrinth', projectId: 'VSNURh3q' }, { mcVersion: MC, loader: { type: 'vanilla' } });
  assert.equal(vanilla, null);
});

test('findSibling: CurseForge compares author IDs, not author names', async () => {
  const hit = (id, name, slug, authorIds) => ({ source: 'curseforge', id, title: name, slug, authorIds, authors: ['Same Name'] });
  const content = (hits) => ({
    sources: { curseforge: { search: async () => ({ hits }), mods: async () => [hit(1, 'Cool Mod (Fabric)', 'cool-mod-fabric', [42])] } },
    projectInfo: async () => hit(1, 'Cool Mod (Fabric)', 'cool-mod-fabric', [42]),
    compatibleVersions: async () => [v1],
  });
  const ok = await findSibling(content([hit(2, 'Cool Mod (NeoForge)', 'cool-mod-neoforge', [42])]), { source: 'curseforge', projectId: 1 }, target);
  assert.equal(ok.project.id, 2);
  assert.equal(await findSibling(content([hit(3, 'Cool Mod (NeoForge)', 'cool-mod-neoforge', [99])]), { source: 'curseforge', projectId: 1 }, target), null, 'same author name, other ID');
  assert.equal(await findSibling(content([hit(4, 'Cool Mod (NeoForge)', 'cool-mod-neoforge', [])]), { source: 'curseforge', projectId: 1 }, target), null, 'no author IDs');
  assert.equal(await findSibling(content([hit(5, 'Cool Mod (NeoForge)', 'cool-mod-neoforge', [77, 42])]), { source: 'curseforge', projectId: 1 }, target), null,
    'the original author is only a co-author there: the primary author is someone else');
});

test('Modrinth owner IDs: only accepted team members marked as owner (v3), whatever the role text says', async () => {
  const ctx = await makeCtx([['GET', /\/v3\/project\/P1\/members$/, () => ({ json: [
    { team_id: 'T', user: { id: 'u-real' }, role: 'Member', is_owner: true, accepted: true, ordering: 0 },
    { team_id: 'T', user: { id: 'u-helper' }, role: 'Owner', is_owner: false, accepted: true, ordering: 1 },
    { team_id: 'T', user: { id: 'u-invited' }, role: 'Owner', is_owner: true, accepted: false, ordering: 2 },
  ] })]]);
  assert.deepEqual(await createSources(ctx).modrinth.ownerUserIds('P1'), ['u-real']);
  await assert.rejects(createSources(await makeCtx([])).modrinth.ownerUserIds('P1'), 'no list means no owner, never "nobody owns it"');
});

// ---- the real template review, with a simulated Modrinth ----------------------------------------------------------------

/**
 * Modrinth mock: C2ME as two projects by one owner (ishland), a lookalike by someone else, Mod Menu (Fabric only), and
 * Text Placeholder API whose NeoForge port belongs to someone else, with the original's owner only a team member there.
 */
function routes() {
  const blobs = {};
  const mkv = (project, id, loaders, num = '0.3.0') => {
    const buf = fabricJar(project.toLowerCase(), project, num);
    const url = `https://cdn.modrinth.com/data/${project}/${id}.jar`;
    blobs[url] = buf;
    return { id, project_id: project, name: num, version_number: num, game_versions: [MC], loaders, version_type: 'release', date_published: '2026-11-01T00:00:00Z',
      files: [{ url, filename: `${id}.jar`, hashes: { sha1: sha1(buf), sha512: sha512(buf) }, size: buf.length, primary: true }], dependencies: [] };
  };
  const projects = {
    VSNURh3q: { title: 'Concurrent Chunk Management Engine (Fabric)', slug: 'c2me-fabric', team: 'T1', owner: 'u-ishland', versions: [mkv('VSNURh3q', 'cf1', ['fabric'])] },
    COlSi5iR: { title: 'Concurrent Chunk Management Engine (NeoForge)', slug: 'c2me-neoforge', team: 'T2', owner: 'u-ishland', versions: [mkv('COlSi5iR', 'cn1', ['neoforge'])] },
    FAKE01: { title: 'Concurrent Chunk Management Engine (NeoForge)', slug: 'c2me-neo-port', team: 'T3', owner: 'u-copycat', versions: [mkv('FAKE01', 'fk1', ['neoforge'], '9.9.9')] },
    mOgUt4GM: { title: 'Mod Menu', slug: 'modmenu', team: 'T4', owner: 'u-prospector', versions: [mkv('mOgUt4GM', 'mm1', ['fabric'])] },
    eXts2L7r: { title: 'Text Placeholder API', slug: 'placeholder-api', team: 'T5', owner: 'u-patbox', versions: [mkv('eXts2L7r', 'pf1', ['fabric'])] },
    DId6OAYY: { title: 'Placeholder API NeoForge', slug: 'placeholder-api-neoforge', team: 'T6', owner: 'u-offset', helpers: ['u-patbox'], versions: [mkv('DId6OAYY', 'pn1', ['neoforge'])] },
  };
  const ids = Object.keys(projects).join('|');
  const pick = (u) => u.match(new RegExp(`project/(${ids})`))[1];
  const filter = (u, list) => {
    const q = new URL(u).searchParams;
    const loaders = q.get('loaders') ? JSON.parse(q.get('loaders')) : null;
    return list.filter((v) => !loaders || v.loaders.some((l) => loaders.includes(l)));
  };
  const asHit = (id) => ({ project_id: id, slug: projects[id].slug, title: projects[id].title, project_type: 'mod', author: projects[id].owner });
  return [
    ['GET', new RegExp(`^${API}/project/(${ids})/version`), (u) => ({ json: filter(u, projects[pick(u)].versions) })],
    ['GET', new RegExp(`^https://api.modrinth.com/v3/project/(${ids})/members`), (u) => {
      const p = projects[pick(u)];
      const member = (id, owner) => ({ team_id: p.team, user: { id, username: `name-${id}` }, role: 'Member', is_owner: owner, accepted: true, ordering: 0 });
      return { json: [member(p.owner, true), ...(p.helpers || []).map((id) => member(id, false))] };
    }],
    ['GET', new RegExp(`^${API}/project/(${ids})$`), (u) => { const id = pick(u); return { json: { id, slug: projects[id].slug, title: projects[id].title, project_type: 'mod', team: projects[id].team, organization: null } }; }],
    ['GET', new RegExp(`^${API}/search\\?`), (u) => {
      const q = new URL(u).searchParams;
      const neoOnly = (q.get('facets') || '').includes('categories:neoforge');
      const found = /placeholder/.test(q.get('query')) ? ['DId6OAYY'] : ['FAKE01', 'COlSi5iR']; // the lookalike ranks first
      return { json: { hits: neoOnly ? found.map(asHit) : [], total_hits: found.length } };
    }],
    ['GET', new RegExp(`^${API}/version/([\\w-]+)$`), (u) => ({ json: Object.values(projects).flatMap((p) => p.versions).find((v) => v.id === u.split('/').pop()) })],
    ['GET', /cdn\.modrinth\.com/, (u) => (blobs[u] ? { body: blobs[u] } : { status: 404, body: 'gone' })],
  ];
}

async function setup() {
  const ctx = await makeCtx(routes());
  const instances = new Instances(ctx);
  const content = new ContentManager(ctx, instances, createSources(ctx));
  const templates = new Templates(ctx, instances, content);
  const t = await templates.saveList({
    name: 'Optimised vanilla', mcVersion: MC, loader: { type: 'fabric' },
    mods: [{ source: 'modrinth', projectId: 'VSNURh3q', title: 'C2ME' }, { source: 'modrinth', projectId: 'mOgUt4GM', title: 'Mod Menu' },
      { source: 'modrinth', projectId: 'eXts2L7r', title: 'Text Placeholder API' }],
  });
  return { ctx, instances, content, templates, t };
}

test('template on another loader: C2ME moves to "Will add" through c2me-neoforge; Mod Menu is not needed', async () => {
  const { templates, t } = await setup();
  const plan = await templates.plan(t.id, { mcVersion: MC, loader: { type: 'neoforge' } });
  const c2me = plan.items.find((i) => i.title === 'C2ME');
  assert.equal(c2me.status, 'add');
  assert.equal(c2me.projectId, 'COlSi5iR', 'the same owner\'s NeoForge project, not the lookalike');
  assert.equal(c2me.versionId, 'cn1');
  assert.equal(c2me.reason, 'Uses the NeoForge edition: Concurrent Chunk Management Engine (NeoForge)');
  assert.deepEqual(c2me.editionOf, { source: 'modrinth', projectId: 'VSNURh3q', title: 'C2ME' });
  const menu = plan.items.find((i) => i.title === 'Mod Menu');
  assert.equal(menu.status, 'skipped');
  assert.equal(menu.reason, 'Not needed on NeoForge, it has its own mod list.');
  const papi = plan.items.find((i) => i.title === 'Text Placeholder API');
  assert.equal(papi.status, 'unavailable', 'a shared non-owner team member is not the same owner');
  assert.equal(papi.projectId, 'eXts2L7r');
  assert.equal(papi.reason, `Not available for NeoForge on Minecraft ${MC}.`);

  // back on Fabric nothing is swapped and Mod Menu is a normal add
  const same = await templates.plan(t.id, { mcVersion: MC, loader: { type: 'fabric' } });
  assert.equal(same.items.find((i) => i.title === 'C2ME').projectId, 'VSNURh3q');
  assert.equal(same.items.find((i) => i.title === 'Mod Menu').status, 'add');
});

test('template on another loader: the edition installs, and is "already installed" once it is there', async () => {
  const { instances, templates, t } = await setup();
  const inst = await instances.create({ name: 'Neo', mcVersion: MC, loader: { type: 'neoforge', version: '26.4.1.1' } });
  const plan = await templates.plan(t.id, { instanceId: inst.id });
  const chosen = plan.items.filter((i) => i.status === 'add');
  const r = await templates.apply(inst.id, chosen, { confirmed: true, templateId: t.id });
  assert.deepEqual(r.problems, []);
  const idx = await instances.readIndex(inst.id);
  const entry = Object.values(idx.files).find((e) => e.projectId === 'COlSi5iR');
  assert.ok(entry, 'c2me-neoforge is in content.json');
  const again = await templates.plan(t.id, { instanceId: inst.id });
  assert.equal(again.items.find((i) => i.title === 'C2ME').status, 'have');
});

test('template on another loader: a template that lists both editions keeps its own, without a duplicate', async () => {
  const { templates } = await setup();
  const both = await templates.saveList({
    name: 'Both', mcVersion: MC, loader: { type: 'fabric' },
    mods: [{ source: 'modrinth', projectId: 'VSNURh3q', title: 'C2ME' }, { source: 'modrinth', projectId: 'COlSi5iR', title: 'C2ME NeoForge' }],
  });
  const plan = await templates.plan(both.id, { mcVersion: MC, loader: { type: 'neoforge' } });
  const adds = plan.items.filter((i) => i.status === 'add');
  assert.deepEqual(adds.map((i) => i.projectId), ['COlSi5iR']);
  assert.equal(adds[0].editionOf, undefined);
});

test('sending a mod to an instance on another loader uses the same owner\'s edition', async () => {
  const { instances, content } = await setup();
  const from = await instances.create({ name: 'Fab', mcVersion: MC, loader: { type: 'fabric', version: '0.17.0' } });
  const to = await instances.create({ name: 'Neo', mcVersion: MC, loader: { type: 'neoforge', version: '26.4.1.1' } });
  const dir = path.join(instances.gameDir(from.id), 'mods');
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'c2me.jar'), fabricJar('c2me', 'C2ME'));
  await instances.withIndex(from.id, (idx) => { idx.files['mods/c2me.jar'] = { source: 'modrinth', projectId: 'VSNURh3q', title: 'C2ME' }; });
  const r = await content.sendToInstance(from.id, ['mods/c2me.jar'], to.id);
  assert.equal(r.unavailable.length, 0);
  assert.equal(r.installed.length, 1);
  assert.match(r.warnings.join('\n'), /used the NeoForge edition, Concurrent Chunk Management Engine \(NeoForge\)/);
  const idx = await instances.readIndex(to.id);
  assert.ok(Object.values(idx.files).some((e) => e.projectId === 'COlSi5iR'));
});
