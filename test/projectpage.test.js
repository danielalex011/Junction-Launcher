'use strict';
// The project window: info panel sections (full and missing data, both sites), version grouping, gallery, embedded videos.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeCtx } = require('./helpers');
const { createSources } = require('../src/core/sources');
const { normalizeMod } = require('../src/core/sources/curseforge');
const pp = require('../src/core/sources/projectpage');

const API = 'https://api.modrinth.com/v2';
const KNOWN = ['26.2', '26.1.2', '26.1.1', '26.1', '1.21.4', '1.21.3', '1.21.2', '1.21.1', '1.21', '1.20.6', '1.20.5', '1.20.4', '1.20.3', '1.20.2', '1.20.1', '1.20', '1.19.4', '1.19.3', '1.19.2', '1.19.1', '1.19', '1.18.2', '1.18.1', '1.18'];

// Shapes as the live APIs sent them (Dec 2026): Modrinth project v2, CurseForge mod v1 incl. the undocumented socialLinks / licenseType / avatarUrl.
const mrFull = {
  id: 'AANobbMI', slug: 'sodium', title: 'Sodium', project_type: 'mod', team: 'T1', organization: 'ORG1', description: 'Fast.', body: '# Hi\n\n<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>',
  downloads: 1234567, followers: 9, published: '2022-02-10T06:28:19Z', updated: '2026-11-30T10:00:00Z', categories: ['optimization', 'fabric'], additional_categories: ['utility'],
  loaders: ['fabric', 'neoforge'], environment: ['client_only'], client_side: 'required', server_side: 'unsupported',
  game_versions: ['1.18.1', '1.18.2', '1.20.1', '1.21', '1.21.1', '1.21.2', '1.21.3', '1.21.4', '26.1', '26.1.1', '26.1.2', '26.2', '24w14a'],
  license: { id: 'LicenseRef-Polyform-Shield-1.0.0', name: 'Polyform Shield License 1.0.0', url: 'https://example.com/LICENSE' },
  issues_url: 'https://github.com/x/sodium/issues', source_url: 'https://github.com/x/sodium', wiki_url: 'https://github.com/x/sodium/wiki', discord_url: 'https://discord.gg/abc',
  donation_urls: [{ id: 'ko-fi', platform: 'Ko-fi', url: 'https://ko-fi.com/x' }, { id: 'other', platform: 'Other', url: 'https://example.org/give' }],
  gallery: [
    { url: 'https://cdn.modrinth.com/b_350.webp', raw_url: 'https://cdn.modrinth.com/b.png', title: 'Second', description: null, created: '2023-04-07T13:33:23Z', featured: false, ordering: 2 },
    { url: 'https://cdn.modrinth.com/a_350.webp', raw_url: 'https://cdn.modrinth.com/a.png', title: 'First', description: 'The title screen', created: '2023-04-06T13:33:23Z', featured: true, ordering: 1 },
    { url: 'javascript:alert(1)', title: 'Bad', ordering: 3 },
  ],
};
const mrBare = { id: 'BARE', slug: 'bare', title: 'Bare', project_type: 'resourcepack', loaders: ['minecraft'], game_versions: [], categories: [], gallery: [], donation_urls: [], license: { id: 'LicenseRef-All-Rights-Reserved', name: '', url: null } };

const cfFull = {
  id: 396246, slug: 'fo', name: 'Fabulously Optimized', classId: 4471, downloadCount: 5000, summary: 's',
  links: { websiteUrl: 'https://www.curseforge.com/minecraft/modpacks/fo', wikiUrl: 'https://wiki.example', issuesUrl: 'https://github.com/fo/fo/issues', sourceUrl: 'https://github.com/fo/fo' },
  socialLinks: [{ type: 1, url: 'https://floss.social/@fo' }, { type: 2, url: 'https://discord.gg/fo' }, { type: 3, url: 'https://download.fo' }, { type: 13, url: 'https://github.com/fo/fo' }, { type: 7, url: 'https://www.patreon.com/fo' }],
  authors: [{ id: 1, name: 'robotkoer', url: 'https://www.curseforge.com/members/robotkoer', avatarUrl: 'https://static-cdn.example/p.png' }, { id: 2, name: 'helper', url: 'https://www.curseforge.com/members/helper' }],
  categories: [{ name: 'Multiplayer' }, { name: 'Extra Lite' }], licenseType: 'All Rights Reserved',
  screenshots: [{ id: 1, title: 'Title screen', description: 'Version in the corner', thumbnailUrl: 'https://media.forgecdn.net/thumbnails/1.png', url: 'https://media.forgecdn.net/1.png' }],
  latestFilesIndexes: [
    { gameVersion: '1.21.1', fileId: 50, filename: 'fo-6.0.zip', releaseType: 1, modLoader: 4 },
    { gameVersion: '26.1.2', fileId: 70, filename: 'fo-8.0-beta.zip', releaseType: 2, modLoader: 4 },
    { gameVersion: '26.1.2', fileId: 69, filename: 'fo-7.9.zip', releaseType: 1, modLoader: 5 },
    { gameVersion: 'Fabric', fileId: 70, filename: 'fo-8.0-beta.zip', releaseType: 2, modLoader: 4 },
  ],
  latestFiles: [{ id: 70, displayName: 'FO 8.0 beta', fileName: 'fo-8.0-beta.zip', fileDate: '2026-12-01T00:00:00Z', releaseType: 2 }],
  dateCreated: '2020-07-17T18:03:25Z', dateModified: '2026-12-02T00:00:00Z', dateReleased: '2026-12-01T00:00:00Z',
};
const cfBare = { id: 5, slug: 'b', name: 'B', classId: 6, links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/b' }, authors: [], categories: [], latestFilesIndexes: [] };

async function modrinthProject(raw) {
  const ctx = await makeCtx([['GET', `${API}/project/${raw.id}`, () => ({ json: raw })]]);
  return createSources(ctx).modrinth.project(raw.id);
}

test('Minecraft versions are grouped like Modrinth, newest first', () => {
  assert.deepEqual(pp.groupGameVersions(mrFull.game_versions, KNOWN), ['26.2', '26.1.x', '1.21.x', '1.20.1', '1.18.1–1.18.2']);
  // Without Mojang's list: runs of consecutive patch numbers, never ".x".
  assert.deepEqual(pp.groupGameVersions(['1.18.1', '1.18.2', '1.19', '1.19.1', '1.19.3']), ['1.19.3', '1.19–1.19.1', '1.18.1–1.18.2']);
  // A line with a hole is split into runs, and a version Mojang's list doesn't know still shows.
  assert.deepEqual(pp.groupGameVersions(['1.20', '1.20.1', '1.20.4', '1.20.5', '1.20.9'], KNOWN), ['1.20.9', '1.20.4–1.20.5', '1.20–1.20.1']);
  // Only snapshots: shown as they are.
  assert.deepEqual(pp.groupGameVersions(['24w13a', '24w14a']), ['24w14a', '24w13a']);
  assert.deepEqual(pp.groupGameVersions([]), []);
});

test('"+N versions" holds everything after the newest five', () => {
  const labels = pp.groupGameVersions(['1.16.5', '1.17.1', '1.18.2', '1.19.2', '1.20.1', '1.21.1', '26.1.2'], KNOWN);
  const { shown, more } = pp.splitVersions(labels);
  assert.deepEqual(shown, ['26.1.2', '1.21.1', '1.20.1', '1.19.2', '1.18.2']);
  assert.deepEqual(more, ['1.17.1', '1.16.5']);
  assert.equal(pp.splitVersions(['1.21.1']).more.length, 0);
});

test('Modrinth panel with full data has every section', async () => {
  const p = await modrinthProject(mrFull);
  const info = pp.projectInfo(p, { known: KNOWN });
  assert.deepEqual(info.compat.versions.shown, ['26.2', '26.1.x', '1.21.x', '1.20.1', '1.18.1–1.18.2']);
  assert.deepEqual(info.compat.versions.more, []);
  assert.deepEqual(info.compat.loaders, ['Fabric', 'NeoForge']);
  assert.equal(info.compat.sides, 'Client-side');
  assert.deepEqual(info.links.map((l) => [l.kind, l.label]), [
    ['issues', 'Issues'], ['source', 'Source code'], ['wiki', 'Wiki'], ['discord', 'Discord'], ['donate', 'Donate on Ko-fi'], ['donate', 'Donate'],
  ]);
  assert.deepEqual(info.tags, ['Optimization', 'Utility'], 'loader names are not tags');
  assert.equal(info.details.downloads, 1234567);
  assert.deepEqual(info.details.license, { label: 'Polyform Shield License 1.0.0', url: 'https://example.com/LICENSE', custom: true });
  assert.equal(info.details.created, '2022-02-10T06:28:19Z');
  assert.equal(info.details.updated, '2026-11-30T10:00:00Z');
  assert.equal(info.details.id, 'AANobbMI');
  assert.equal(info.extrasPending, true, 'creators and latest file come from projectExtras');
  assert.equal(info.creators, undefined);
});

test('Modrinth panel with missing data leaves those sections out', async () => {
  const p = await modrinthProject(mrBare);
  const info = pp.projectInfo(p, { known: KNOWN });
  assert.equal(info.compat, undefined, 'no versions, no real loaders, no sides');
  assert.equal(info.links, undefined);
  assert.equal(info.tags, undefined);
  assert.deepEqual(info.details, { license: { label: 'All rights reserved', url: null, custom: false }, id: 'BARE' });
  assert.deepEqual(pp.galleryOf(p), []);
});

test('Modrinth sides fall back to client_side / server_side', () => {
  assert.equal(pp.sidesLabel({ clientSide: 'required', serverSide: 'required' }), 'Client and server');
  assert.equal(pp.sidesLabel({ clientSide: 'optional', serverSide: 'required' }), 'Server-side, client optional');
  assert.equal(pp.sidesLabel({ clientSide: 'unknown', serverSide: 'required' }), null);
  assert.equal(pp.sidesLabel({ environment: ['client_and_server'] }), 'Client and server');
});

test('licenses read as people expect', () => {
  assert.equal(pp.licenseInfo({ id: 'LicenseRef-All-Rights-Reserved' }).label, 'All rights reserved');
  assert.deepEqual(pp.licenseInfo({ id: 'LicenseRef-My-Terms', name: 'LicenseRef-My-Terms', url: 'https://x.example/terms' }), { label: 'My Terms', url: 'https://x.example/terms', custom: true });
  assert.deepEqual(pp.licenseInfo({ id: 'MIT', name: 'MIT License', url: null }), { label: 'MIT', title: 'MIT License', url: null, custom: false });
  assert.equal(pp.licenseInfo({ id: 'LicenseRef-X', url: 'javascript:alert(1)' }).url, null);
  assert.equal(pp.licenseInfo({}), null);
});

test('CurseForge panel with full data has every section', () => {
  const p = { ...normalizeMod(cfFull), source: 'curseforge' };
  const info = pp.projectInfo(p, { known: KNOWN });
  assert.deepEqual(info.compat.versions.shown, ['26.1.2', '1.21.1']);
  assert.deepEqual(info.compat.loaders, ['Fabric', 'Quilt']);
  assert.equal(info.compat.sides, null, 'CurseForge does not say');
  assert.deepEqual(info.links.map((l) => [l.kind, l.label, l.url]), [
    ['issues', 'Issues', 'https://github.com/fo/fo/issues'],
    ['source', 'Source code', 'https://github.com/fo/fo'],
    ['wiki', 'Wiki', 'https://wiki.example'],
    ['discord', 'Discord', 'https://discord.gg/fo'],
    ['website', 'Website', 'https://download.fo'],
    ['donate', 'Donate on Patreon', 'https://www.patreon.com/fo'],
    ['social', 'Mastodon', 'https://floss.social/@fo'],
  ], 'the GitHub social link is the source link already');
  assert.deepEqual(info.tags, ['Multiplayer', 'Extra Lite']);
  assert.deepEqual(info.creators, [
    { name: 'robotkoer', role: 'Owner', avatar: 'https://static-cdn.example/p.png', url: 'https://www.curseforge.com/members/robotkoer' },
    { name: 'helper', role: 'Author', avatar: null, url: 'https://www.curseforge.com/members/helper' },
  ]);
  assert.deepEqual(info.details, { downloads: 5000, license: { label: 'All rights reserved', url: null, custom: false }, created: '2020-07-17T18:03:25Z', updated: '2026-12-01T00:00:00Z', id: '396246' });
  assert.deepEqual(info.latest, { id: 70, name: 'FO 8.0 beta', versionNumber: '', gameVersion: '26.1.2', loaders: ['Fabric'], releaseType: 'beta', date: '2026-12-01T00:00:00Z' });
  assert.equal(info.extrasPending, undefined);
  assert.deepEqual(pp.galleryOf(p), [{ thumb: 'https://media.forgecdn.net/thumbnails/1.png', full: 'https://media.forgecdn.net/1.png', title: 'Title screen', description: 'Version in the corner', date: null }]);
});

test('CurseForge panel with missing data leaves those sections out', () => {
  const p = { ...normalizeMod(cfBare), source: 'curseforge' };
  const info = pp.projectInfo(p, { known: KNOWN });
  assert.deepEqual(Object.keys(info), ['details']);
  assert.deepEqual(info.details, { id: '5' });
  assert.deepEqual(pp.galleryOf(p), []);
  // The latest file without a date: still shown, the bigger file id wins.
  const noDates = { ...normalizeMod({ ...cfFull, latestFiles: [] }), source: 'curseforge' };
  const l = pp.projectInfo(noDates).latest;
  assert.equal(l.id, 70);
  assert.equal(l.date, null);
});

test('gallery keeps the site order, uses the full picture for viewing and drops unsafe addresses', async () => {
  const p = await modrinthProject(mrFull);
  assert.deepEqual(pp.galleryOf(p), [
    { thumb: 'https://cdn.modrinth.com/a_350.webp', full: 'https://cdn.modrinth.com/a.png', title: 'First', description: 'The title screen', date: '2023-04-06T13:33:23Z' },
    { thumb: 'https://cdn.modrinth.com/b_350.webp', full: 'https://cdn.modrinth.com/b.png', title: 'Second', description: null, date: '2023-04-07T13:33:23Z' },
  ]);
});

test('Modrinth creators: organization, then owner and members; fetched once per project; a missing organization is fine', async () => {
  const routes = [
    ['GET', `${API}/project/P1/members`, () => ({ json: [
      { team_id: 't', role: 'Developer', is_owner: false, ordering: 2, user: { username: 'dev', avatar_url: 'https://a/dev.png' } },
      { team_id: 't', role: 'Lead', is_owner: true, ordering: 5, user: { username: 'boss', avatar_url: 'https://a/boss.png' } },
    ] })],
    ['GET', 'https://api.modrinth.com/v3/project/P1/organization', () => ({ json: { id: 'o', slug: 'cool-org', name: 'Cool Org', icon_url: 'https://a/org.png' } })],
    ['GET', /\/v2\/project\/P1\/version/, () => ({ json: [
      { id: 'v1', project_id: 'P1', name: 'Old', version_number: '1.0', game_versions: ['1.21.1'], loaders: ['fabric'], version_type: 'release', date_published: '2026-01-01T00:00:00Z', files: [] },
      { id: 'v3', project_id: 'P1', name: 'New beta', version_number: '2.1-beta', game_versions: ['26.1', '26.1.2'], loaders: ['fabric', 'quilt'], version_type: 'beta', date_published: '2026-12-01T00:00:00Z', files: [] },
      { id: 'v2', project_id: 'P1', name: 'New', version_number: '2.0', game_versions: ['26.1.2'], loaders: ['fabric'], version_type: 'release', date_published: '2026-11-01T00:00:00Z', files: [] },
    ] })],
    ['GET', `${API}/project/P2/members`, () => ({ json: [{ role: 'Owner', is_owner: true, user: { username: 'solo', avatar_url: null } }] })],
    ['GET', 'https://api.modrinth.com/v3/project/P2/organization', () => ({ status: 404, json: { error: 'not_found' } })],
    ['GET', /\/v2\/project\/P2\/version/, () => ({ json: [] })],
  ];
  const ctx = await makeCtx(routes);
  const sources = createSources(ctx);
  pp.extrasCache.clear();
  const x = await pp.projectExtras(sources, 'modrinth', 'P1');
  assert.deepEqual(x.creators, [
    { name: 'Cool Org', role: 'Organization', avatar: 'https://a/org.png', url: 'https://modrinth.com/organization/cool-org' },
    { name: 'boss', role: 'Owner', avatar: 'https://a/boss.png', url: 'https://modrinth.com/user/boss' },
    { name: 'dev', role: 'Developer', avatar: 'https://a/dev.png', url: 'https://modrinth.com/user/dev' },
  ]);
  assert.deepEqual(x.latest, { id: 'v3', name: 'New beta', versionNumber: '2.1-beta', gameVersion: '26.1.2', loaders: ['Fabric', 'Quilt'], releaseType: 'beta', date: '2026-12-01T00:00:00Z' });
  const before = ctx.requestLog.length;
  assert.deepEqual(await pp.projectExtras(sources, 'modrinth', 'P1'), x);
  assert.equal(ctx.requestLog.length, before, 'second look comes from the cache');

  const y = await pp.projectExtras(sources, 'modrinth', 'P2');
  assert.deepEqual(y.creators, [{ name: 'solo', role: 'Owner', avatar: null, url: 'https://modrinth.com/user/solo' }]);
  assert.equal(y.latest, undefined, 'no versions, no latest file');
  assert.deepEqual(await pp.projectExtras(sources, 'curseforge', '5'), {}, 'CurseForge has it all in the project already');
});

test('YouTube embeds become "Watch on YouTube" cards, other iframes become link cards, none are left', () => {
  const html = [
    '<p><iframe allowfullscreen="allowfullscreen" src="https://www.youtube.com/embed/gSdaxuLQ0Fw?wmode=transparent" height="358" width="638"></iframe></p>',
    "<iframe src='//www.youtube-nocookie.com/embed/dQw4w9WgXcQ'></iframe>",
    '<IFRAME SRC="https://youtu.be/abcdefghijk">fallback text</IFRAME>',
    '<iframe src="https://example.com/x?a=1&amp;b=&quot;2&quot;"></iframe>',
    '<iframe src="javascript:alert(1)"></iframe><iframe>',
  ].join('\n');
  const out = pp.embedsToCards(html);
  assert.doesNotMatch(out, /<\/?iframe/i);
  assert.equal((out.match(/class="jx-embed jx-video"/g) || []).length, 3);
  for (const id of ['gSdaxuLQ0Fw', 'dQw4w9WgXcQ', 'abcdefghijk']) {
    assert.ok(out.includes(`href="https://www.youtube.com/watch?v=${id}"`), id);
    assert.ok(out.includes(`src="https://i.ytimg.com/vi/${id}/hqdefault.jpg"`), id);
  }
  assert.equal((out.match(/Watch on YouTube/g) || []).length, 3);
  assert.ok(out.includes('<a class="jx-embed jx-link" href="https://example.com/x?a=1&amp;b=&quot;2&quot;"'), 'the address stays escaped');
  assert.ok(out.includes('<span class="jx-host">example.com</span>'));
  assert.doesNotMatch(out, /javascript:/);
  assert.equal(pp.youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10'), 'dQw4w9WgXcQ');
  assert.equal(pp.youtubeId('https://evil.example/embed/dQw4w9WgXcQ'), null);
});

test('a picture linking to a YouTube video becomes the same card; other linked pictures stay', () => {
  // Fabulously Optimized on Modrinth: [![Video review](https://img.youtube.com/vi/ID/hqdefault.jpg)](https://www.youtube.com/watch?v=ID)
  const md = '[![Video review](https://img.youtube.com/vi/bb8G9X5Q_4I/hqdefault.jpg)](https://www.youtube.com/watch?v=bb8G9X5Q_4I)\n\n[![Rate](https://i.ibb.co/x/rate.png)](https://download.fo/rate)';
  const out = pp.descriptionHtml({ body: md, bodyFormat: 'markdown' });
  assert.equal((out.match(/class="jx-embed jx-video"/g) || []).length, 1);
  assert.ok(out.includes('href="https://www.youtube.com/watch?v=bb8G9X5Q_4I"'));
  assert.match(out, /Watch on YouTube<svg class="jx-out"/, 'the label says where it goes');
  assert.match(out, /<path d="M45 24 27 14v20"/, 'play icon on the thumbnail');
  assert.ok(out.includes('<a href="https://download.fo/rate"><img src="https://i.ibb.co/x/rate.png" alt="Rate"></a>'), 'a non-video picture link is left alone');
  // CurseForge HTML with a linked thumbnail and attributes in another order.
  const cf = pp.embedsToCards('<p><a rel="nofollow" href="https://youtu.be/gSdaxuLQ0Fw"> <img src="https://i.ytimg.com/vi/gSdaxuLQ0Fw/0.jpg" width="400"> </a></p>');
  assert.match(cf, /^<p><a class="jx-embed jx-video" href="https:\/\/www\.youtube\.com\/watch\?v=gSdaxuLQ0Fw"/);
});

test('the project window shows dates as "7 Apr 2023", never 4/7/2023', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'browse.js'), 'utf8');
  assert.doesNotMatch(src, /toLocaleDateString|Date\([^)]*\)\.toLocaleString\(\)/);
  const helpers = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'helpers.js'), 'utf8');
  const fmt = new Function(`${helpers.match(/const MONTHS_SHORT[^\n]*\n/)[0]}${helpers.match(/function fmtDay\(ts\) \{[\s\S]*?\n\}/)[0]}\n${helpers.match(/function fmtDayTime\(ts\) \{[\s\S]*?\n\}/)[0]}\nreturn { fmtDay, fmtDayTime };`)();
  assert.equal(fmt.fmtDay(new Date(2023, 3, 7, 13, 33).getTime()), '7 Apr 2023');
  assert.equal(fmt.fmtDayTime(new Date(2023, 3, 7, 9, 5).getTime()), '7 Apr 2023, 09:05');
  assert.equal(fmt.fmtDay('not a date'), '');
  assert.match(src, /discord: 'chat'/, 'Discord has its own icon, not the person icon');
  assert.match(helpers, /^\s+chat: '/m);
});

test('descriptions from both sites come out without iframes', () => {
  const md = pp.descriptionHtml({ body: mrFull.body, bodyFormat: 'markdown' });
  assert.match(md, /<h1>Hi<\/h1>/);
  assert.match(md, /Watch on YouTube/);
  assert.doesNotMatch(md, /<iframe/i);
  const cf = pp.descriptionHtml({ body: '<p>x</p><iframe src="https://www.youtube.com/embed/gSdaxuLQ0Fw"></iframe>', bodyFormat: 'html' });
  assert.doesNotMatch(cf, /<iframe/i);
  assert.match(cf, /jx-video/);
  assert.equal(pp.descriptionHtml({ body: '' }), '');
});

test('the project window wires up the panel, gallery tab and picture viewer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'browse.js'), 'utf8');
  assert.match(src, /pictures\.length \? \['gallery', `Gallery \(\$\{pictures\.length\}\)`\] : null/, 'Gallery tab only with pictures, with the count');
  assert.match(src, /\+\$\{versions\.more\.length\} versions/);
  assert.match(src, /call\('browse:projectExtras'/);
  assert.match(src, /frame-src 'none'/, 'the description frame refuses frames itself too');
  assert.doesNotMatch(src, /onclick: \(\) => call\('shell:open', project\.links\.(source|issues)\)/, 'Source / Issues moved into the panel');
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(main, /handle\('browse:projectExtras'/);
});
