'use strict';
// The Crash Assistant: the analyzer on trimmed real crash files (test/fixtures/crash, see its README), the scrubber,
// crash detection, the jar package index, the whole diagnosis on a game folder, and the card in the Logs tab.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { analyzeCrash, crashSummary, scrub, javaForClassVersion } = require('../src/core/minecraft/crashanalyzer');
const crashfiles = require('../src/core/minecraft/crashfiles');
const modchanges = require('../src/core/minecraft/modchanges');
const culprit = require('../src/core/minecraft/culprit');
const { Instances } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { makeCtx, tmpDir, fabricJar } = require('./helpers');
const { openPage } = require('./fakedom');

const FIX = path.join(__dirname, 'fixtures', 'crash');
const AS = { 'crash-report.txt': 'crashReport', 'latest.log': 'latestLog', 'hs_err.log': 'hsErr', 'output.txt': 'output' };
function fixture(name) {
  const input = {};
  for (const f of fs.readdirSync(path.join(FIX, name))) input[AS[f]] = fs.readFileSync(path.join(FIX, name, f), 'utf8');
  return input;
}
const mod = (modId, title, extra = {}) => ({ file: `mods/${modId}.jar`, fileName: `${modId}.jar`, modId, title, enabled: true, source: 'modrinth', projectId: `p-${modId}`, layer: 'mine', ...extra });

// [fixture, installed mods, package index, expected cause, expected mod ids (in order), extra checks]
const CASES = [
  ['fabric-missing-dependency', [mod('betterstats', 'Better Statistics Screen'), mod('sodium', 'Sodium')], null, 'missing-dependency', ['betterstats'],
    (r) => { assert.equal(r.details.missing[0].modId, 'tcdcommons'); assert.equal(r.details.missing[0].version, 'version 3.12.2 or later'); assert.equal(r.fixes[0].kind, 'install'); assert.equal(r.fixes[0].query, 'tcdcommons'); }],
  // Real (Optimised vanilla, Dec 2026): Fabric API switched off. Twelve mods ask for fabric-api, LambDynamicLights for one of its modules.
  ['fabric-api-turned-off', [mod('almanac', 'Almanac'), mod('hotwire', 'Hotwire'), mod('lambdynlights', 'LambDynamicLights'), mod('fabric-api', 'Fabric API', { enabled: false })], null, 'missing-dependency',
    ['almanac', 'dungeonconfig', 'betteradvancements', 'controlling', 'entityculling', 'hotwire', 'lambdynlights', 'letmedespawn', 'mousetweaks', 'opticore', 'particlerain', 'transition', 'trender'],
    (r) => {
      assert.ok(r.details.missing.every((m) => m.modId === 'fabric-api' && m.name === 'Fabric API'), 'fabric-resource-conditions-api-v1 is Fabric API');
      assert.equal(r.short, 'Fabric API is turned off');
      assert.equal(r.sentence, '13 of your mods need Fabric API to start.');
      assert.deepEqual(r.fixes.map((f) => [f.kind, f.label]), [['enable', 'Turn Fabric API back on']], 'no "Open X\'s page" per mod');
    }],
  ['neoforge-missing-dependency', [mod('monocle', 'Monocle')], null, 'missing-dependency', ['monocle'], (r) => assert.match(r.title, /Monocle needs embeddium/)],
  ['neoforge-report-missing-dependency', [], null, 'missing-dependency', ['disenchanting_table'], (r) => assert.equal(r.details.missing[0].modId, 'monolib')],
  ['connector-missing-dependency', [mod('betterend', 'Better End'), mod('betternether', 'Better Nether')], null, 'missing-dependency', ['betterend', 'betternether'], (r) => assert.equal(r.fixes[0].query, 'bclib')],
  ['neoforge-wrong-dependency-version', [mod('betterblockentities', 'Better Block Entities'), mod('sodium', 'Sodium')], null, 'incompatible-mods', ['betterblockentities', 'sodium'],
    (r) => assert.match(r.explanation, /needs Sodium \[0\.8\.12,\), but 0\.6\.13\+mc1\.21\.1 is installed/)],
  ['fabric-breaks', [mod('sodium', 'Sodium'), mod('iris', 'Iris Shaders')], null, 'incompatible-mods', ['sodium', 'iris']],
  ['kubejs-incompatible-mod', [mod('letmedespawn', 'Let Me Despawn')], null, 'incompatible-mods', ['letmedespawn'],
    (r) => { assert.match(r.explanation, /same items to not stack/); assert.deepEqual(r.fixes.map((f) => f.kind), ['disable']); }],
  ['sodium-option-clash', [mod('chloride', '(Sodium) Chloride'), mod('borderlesswindow', 'Borderless Window')], null, 'incompatible-mods', ['borderlesswindow', 'chloride'],
    (r) => assert.deepEqual(r.fixes.map((f) => f.kind), ['disable', 'disable'])],
  ['fabric-wrong-minecraft', [mod('item_descriptions', 'Item Descriptions')], null, 'wrong-game-version', ['item_descriptions'], (r) => assert.match(r.explanation, /Minecraft .*26\.1 \(inclusive\).*this instance runs 26\.2/)],
  ['fabric-old-loader', [mod('rrls', 'Remove Reloading Screen')], null, 'wrong-game-version', ['rrls'], (r) => { assert.match(r.title, /needs a newer Fabric Loader/); assert.equal(r.fixes[0].kind, 'settings'); }],
  ['fabric-wrong-java', [], null, 'java-version', ['c2me-opts-natives-math'], (r) => { assert.equal(r.details.needJava, 25); assert.equal(r.details.hadJava, 21); assert.equal(r.fixes[0].kind, 'java'); }],
  ['constructed-java-class-version', [mod('sodium', 'Sodium')], { prefixes: { 'net.caffeinemc.mods': 'sodium' } }, 'java-version', ['sodium'], (r) => { assert.equal(r.details.needJava, 21); assert.equal(r.details.hadJava, 17); }],
  ['out-of-memory', [], null, 'out-of-memory', [], (r) => assert.deepEqual(r.fixes.map((f) => f.kind), ['memory'])],
  ['fabric-mixin-before-entrypoint', [mod('rrls', 'Remove Reloading Screen'), mod('sodium', 'Sodium')], null, 'mixin-failed', ['rrls'],
    (r) => { assert.equal(r.details.mixinConfig, 'rrls.mixins.json'); assert.match(r.explanation, /that isn't there/); }],
  ['mixin-injection-report', [mod('voxy', 'Voxy'), mod('sodium', 'Sodium')], null, 'mixin-failed', ['voxy'], (r) => assert.equal(r.details.mixinConfig, 'client.voxy.mixins.json')],
  ['fabric-entrypoint-report', [mod('wynntils', 'Wynntils')], null, 'mod-crashed', ['wynntils'], (r) => assert.equal(r.confidence, 'high')],
  ['forge-failed-to-load', [mod('simplerpc', 'Simple RPC')], null, 'mod-crashed', ['simplerpc'], (r) => assert.equal(r.title, 'Simple RPC crashed while the game was starting')],
  ['nvidia-driver-hs-err', [], null, 'graphics-driver', [], (r) => { assert.equal(r.details.vendor, 'NVIDIA'); assert.equal(r.confidence, 'high'); assert.deepEqual(r.verdict.fixes.map((f) => [f.kind, f.url]), [['driver', 'https://www.nvidia.com/en-us/drivers/']]); }],
  ['vulkan-device-lost', [], null, 'graphics-driver', []],
  ['constructed-glfw-driver', [], null, 'graphics-driver', []],
  ['constructed-broken-config', [mod('create', 'Create')], null, 'broken-config', ['create'], (r) => { assert.equal(r.details.configFile, 'config/create-client.toml'); assert.deepEqual(r.fixes[0], { kind: 'config', path: 'config/create-client.toml', label: 'Open config file' }); }],
  ['constructed-corrupt-jar', [mod('lithium', 'Lithium', { fileName: 'lithium-fabric-0.15.0+mc1.21.1.jar', file: 'mods/lithium-fabric-0.15.0+mc1.21.1.jar' })], null, 'corrupt-jar', ['lithium']],
  ['constructed-duplicate-mods', [mod('jei', 'JEI', { fileName: 'jei-1.21.1-neoforge-19.21.0.247.jar' }), mod('jei', 'JEI', { fileName: 'jei-1.21.1-neoforge-19.20.0.241.jar', file: 'mods/jei-old.jar' })], null, 'duplicate-mods', ['jei'],
    (r) => { assert.equal(r.mods.length, 2); assert.deepEqual(r.fixes.map((f) => f.file), ['mods/jei-old.jar']); }],
  ['mod-version-mismatch', [mod('sophisticated_jei_index', 'Sophisticated JEI Index'), mod('sophisticatedbackpacks', 'Sophisticated Backpacks')],
    { prefixes: { 'net.p3pp3rf1y.sophisticatedbackpacks': 'sophisticatedbackpacks', 'com.sbjeiindex.util': 'sophisticated_jei_index' } }, 'mod-mismatch', ['sophisticated_jei_index', 'sophisticatedbackpacks']],
  ['suspected-mods', [mod('moonlight', 'Moonlight Library')], null, 'suspected-mod', ['moonlight']],
  ['neoforge-stack-trace', [mod('twilightforest', 'The Twilight Forest')], null, 'stack-trace', ['twilightforest'], (r) => assert.equal(r.confidence, 'medium')],
  ['fabric-stack-trace-packages', [mod('wilderwild', 'Wilder Wild'), mod('create', 'Create')], { prefixes: { 'net.frozenblock.wilderwild': 'wilderwild', 'com.zurrtum.create': 'create' } }, 'stack-trace', ['wilderwild']],
  // A FATAL mixin line in the log, but the game went on: the crash report decides.
  ['harmless-fatal-mixin', [mod('twilightforest', 'The Twilight Forest'), mod('wover', 'WorldWeaver')], null, 'stack-trace', ['twilightforest']],
  ['unknown-watchdog', [], null, 'unknown', [], (r) => { assert.equal(r.confidence, 'low'); assert.ok(r.evidenceLines.length >= 3 && r.evidenceLines.length <= 10); assert.match(r.evidenceLines.join('\n'), /Watchdog/); }],
];

test('every fixture folder has a case, and every case a folder', () => {
  const folders = fs.readdirSync(FIX).filter((f) => fs.statSync(path.join(FIX, f)).isDirectory()).sort();
  assert.deepEqual([...new Set([...CASES.map((c) => c[0]), 'out-of-stack-space'])].sort(), folders);
});

for (const [name, mods, packages, cause, modIds, more] of CASES) {
  test(`analyzer: ${name} -> ${cause}`, () => {
    const r = analyzeCrash({ ...fixture(name), mods, packages });
    assert.equal(r.cause, cause, `${r.title}\n${r.evidenceLines.join('\n')}`);
    assert.deepEqual(r.modIds, modIds);
    assert.ok(['high', 'medium', 'low'].includes(r.confidence));
    assert.ok(r.title && r.explanation && r.short);
    assert.match(r.explanation, /Play again|press Play|share it|crash report|update|Update/, 'says what to do next');
    assert.ok(r.evidenceLines.length > 0 && r.evidenceLines.length <= 10);
    if (more) more(r);
  });
}

test('analyzer: not "out of memory" for LWJGL\'s "Out of stack space" (more memory would not help)', () => {
  const r = analyzeCrash(fixture('out-of-stack-space'));
  assert.notEqual(r.cause, 'out-of-memory');
});

test('analyzer: fixes only offer what makes sense for the mods', () => {
  const missingFromDisk = analyzeCrash({ ...fixture('suspected-mods'), mods: [] });
  assert.deepEqual(missingFromDisk.fixes, [], 'no Turn off / page buttons for a mod that is not installed');
  const off = analyzeCrash({ ...fixture('suspected-mods'), mods: [mod('moonlight', 'Moonlight Library', { enabled: false })] });
  assert.deepEqual(off.fixes.map((f) => f.kind), ['page'], 'no Turn off for a mod that is already off');
});

test('analyzer: nothing to read at all', () => {
  const r = analyzeCrash({ exitCode: 1 });
  assert.equal(r.cause, 'unknown');
  assert.match(r.explanation, /no crash report or log/);
});

const MISSING_CLASS = '[16:46:14] [main/WARN]: Error loading class: com/example/Absent (java.lang.ClassNotFoundException: com/example/Absent)';
const MISSING_CLASS_NEO = '[11Dec2026 16:39:48.600] [main/WARN] [mixin/]: Error loading class: com/example/Gone (java.lang.ClassNotFoundException: com/example/Gone)';

test('unknown crash: harmless "Error loading class" warnings are left out, everything else stays', () => {
  const keep = [
    '[16:46:15] [main/ERROR]: Error loading class: com/example/Real (java.lang.ClassNotFoundException: com/example/Real)',
    '[16:46:15] [main/WARN]: Could not read the thing: java.io.IOException: disk',
    '[16:46:16] [Render thread/ERROR]: Something went wrong',
    'java.lang.IllegalStateException: Exploded',
  ];
  const r = analyzeCrash({ latestLog: [...Array(12).fill(MISSING_CLASS), MISSING_CLASS_NEO, ...keep].join('\n'), exitCode: 1 });
  assert.equal(r.cause, 'unknown');
  assert.deepEqual(r.evidenceLines, keep);
  const report = analyzeCrash({ ...fixture('unknown-watchdog'), latestLog: MISSING_CLASS });
  assert.deepEqual(report.evidenceLines, analyzeCrash(fixture('unknown-watchdog')).evidenceLines, 'crash report lines are untouched');
});

test('unknown crash: with only harmless lines, the card and Copy summary say the logs show no clear error', () => {
  const input = { latestLog: ['[16:46:13] [main/INFO]: Loading 12 mods', MISSING_CLASS, MISSING_CLASS_NEO].join('\n'), exitCode: 1 };
  const changed = { kind: 'added', now: { modId: 'sodium', title: 'Sodium', file: 'mods/sodium.jar', version: '1' }, prev: null, modId: 'sodium', title: 'Sodium', file: 'mods/sodium.jar', to: '1' };
  for (const extra of [{}, { changes: [] }, { changes: [changed], mods: [mod('sodium', 'Sodium')] }]) {
    const r = analyzeCrash({ ...input, ...extra });
    assert.equal(r.cause, 'unknown');
    assert.deepEqual(r.evidenceLines, []);
    const summary = crashSummary(r);
    assert.match(summary, /The logs show no clear error/);
    assert.ok(!/ClassNotFoundException|Lines from the logs/.test(summary), summary);
    assert.match(cardPage({ ...r, files: {}, summary }).page.all('.crash-card')[0].textContent, /The logs show no clear error/);
  }
});

test('javaForClassVersion', () => {
  assert.equal(javaForClassVersion('52.0'), 8);
  assert.equal(javaForClassVersion(61), 17);
  assert.equal(javaForClassVersion('65.0'), 21);
  assert.equal(javaForClassVersion(69), 25);
});

test('scrub hides user names in paths, tokens, session ids, UUIDs and the player name', () => {
  const s = scrub([
    'C:\\Users\\alice\\AppData\\Roaming\\Junction\\data',
    '/C:/Users/alice/curseforge/minecraft/Instances/Pack/mods/a.jar',
    '/home/bob/.minecraft and /Users/carol/Library',
    '--accessToken eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl --uuid 1234abcd',
    '[--username, Steve2, --uuid, 0123456789abcdef0123456789abcdef, --accessToken, ❄❄❄❄, --clientId, f56bff-10e4540-fdd3f7, --xuid, 2535444075684444, --userType, msa]',
    'Session ID is token:abc.def.ghi:0123456789abcdef0123456789abcdef',
    'Preparing crash report with UUID b81b38de-fda2-4aba-aa9e-0ad58b89a9cd',
    'Setting user: Steve2', 'Steve2 joined the game', 'access_token=abcdef123456',
  ].join('\n'), { names: ['alice', 'Steve2'] });
  for (const secret of ['alice', 'bob', 'carol', 'Steve2', 'eyJhbG', '2535444075684444', 'f56bff', '1234abcd', 'abc.def.ghi', 'b81b38de', '0123456789abcdef', 'abcdef123456']) assert.ok(!s.includes(secret), `${secret} is still there:\n${s}`);
  assert.match(s, /C:\\Users\\<user>\\AppData/);
  assert.match(s, /--userType, msa/, 'other arguments stay readable');
});

test('crashSummary is scrubbed and names the cause, the mods and the lines', () => {
  const r = analyzeCrash({ ...fixture('fabric-breaks'), mods: [mod('sodium', 'Sodium'), mod('iris', 'Iris Shaders')] });
  const s = crashSummary({ ...r, evidenceLines: [...r.evidenceLines, 'C:\\Users\\alice\\x --xuid 99999999'] }, { instanceName: 'My pack', mcVersion: '26.3', loader: 'Fabric 0.17', exitCode: 1, when: Date.UTC(2026, 11, 21, 12, 0), names: ['alice'] });
  assert.match(s, /^Minecraft crash in My pack \(Minecraft 26\.3, Fabric 0\.17\)/);
  assert.match(s, /^Cause: Sodium and Iris Shaders clash$/m, 'the verdict line first');
  assert.match(s, /What the logs say: Sodium doesn't work with this version of Iris Shaders/);
  assert.match(s, /Mods involved: Sodium \(sodium\), Iris Shaders \(iris\)/);
  assert.match(s, /Exit code: 1/);
  assert.ok(!s.includes('alice') && !s.includes('99999999'));
});

test('sessionCrashed: a non-zero exit or a new crash file; never when stopped from Junction', () => {
  assert.equal(crashfiles.sessionCrashed({ code: 0, files: {} }), false);
  assert.equal(crashfiles.sessionCrashed({ code: 1, files: {} }), true);
  assert.equal(crashfiles.sessionCrashed({ code: -1073740791, files: {} }), true);
  assert.equal(crashfiles.sessionCrashed({ code: 0, files: { crashReport: 'x' } }), true, 'the game wrote a crash report and still exited normally');
  assert.equal(crashfiles.sessionCrashed({ code: 0, files: { hsErr: 'x' } }), true);
  assert.equal(crashfiles.sessionCrashed({ code: 1, killed: true, files: { crashReport: 'x' } }), false);
  assert.equal(crashfiles.sessionCrashed({ code: null, files: {} }), false);
});

test('findCrashFiles only takes files from this session; readCrashTexts keeps the end of latest.log', async () => {
  const game = tmpDir();
  fs.mkdirSync(path.join(game, 'crash-reports'));
  fs.mkdirSync(path.join(game, 'logs'));
  const old = (p) => { const t = new Date(Date.now() - 3600e3); fs.utimesSync(p, t, t); };
  fs.writeFileSync(path.join(game, 'crash-reports', 'crash-2026-01-01_00.00.00-client.txt'), 'old');
  old(path.join(game, 'crash-reports', 'crash-2026-01-01_00.00.00-client.txt'));
  fs.writeFileSync(path.join(game, 'logs', 'latest.log'), 'from last week');
  old(path.join(game, 'logs', 'latest.log'));
  const since = Date.now();
  let files = await crashfiles.findCrashFiles(game, since);
  assert.deepEqual(files, { crashReport: null, hsErr: null, latestLog: null }, 'a latest.log from an older session is not this crash');
  fs.writeFileSync(path.join(game, 'crash-reports', 'crash-2026-12-21_10.00.00-client.txt'), '---- Minecraft Crash Report ----');
  fs.writeFileSync(path.join(game, 'hs_err_pid123.log'), '# A fatal error');
  fs.writeFileSync(path.join(game, 'logs', 'latest.log'), Array.from({ length: 2500 }, (_, i) => `line ${i}`).join('\n'));
  fs.writeFileSync(path.join(game, 'notes.txt'), 'not a crash file');
  files = await crashfiles.findCrashFiles(game, since);
  assert.equal(path.basename(files.crashReport), 'crash-2026-12-21_10.00.00-client.txt');
  assert.equal(path.basename(files.hsErr), 'hs_err_pid123.log');
  const texts = await crashfiles.readCrashTexts(files);
  const lines = texts.latestLog.split('\n');
  assert.equal(lines.length, 2000);
  assert.equal(lines[0], 'line 500');
  assert.equal(texts.hsErr, '# A fatal error');
});

function jarWith(classes, extra = {}) {
  const zip = new AdmZip();
  for (const c of classes) zip.addFile(`${c}.class`, Buffer.from('cafebabe'));
  for (const [n, v] of Object.entries(extra)) zip.addFile(n, Buffer.from(v));
  return zip.toBuffer();
}

test('packageIndex: packages and mixin configs per mod, shared packages left out, cached per jar sha1', async () => {
  const dir = tmpDir();
  const cache = tmpDir();
  const a = path.join(dir, 'wilderwild.jar');
  const b = path.join(dir, 'create.jar');
  const c = path.join(dir, 'noid.jar');
  fs.writeFileSync(a, jarWith(['net/frozenblock/wilderwild/block/Snow', 'net/frozenblock/wilderwild/Main', 'com/shaded/lib/Util'], { 'wilderwild.mixins.json': '{}' }));
  fs.writeFileSync(b, jarWith(['com/zurrtum/create/AllBlocks', 'com/shaded/lib/Util']));
  fs.writeFileSync(c, jarWith(['org/example/thing/X']));
  const mods = [
    { path: a, fileName: 'wilderwild.jar', modId: 'wilderwild', enabled: true },
    { path: b, fileName: 'create.jar', modId: 'create', enabled: true },
    { path: c, fileName: 'noid.jar', modId: null, enabled: true },
    { path: path.join(dir, 'off.jar.disabled'), fileName: 'off.jar', modId: 'off', enabled: false },
  ];
  const idx = await crashfiles.packageIndex(cache, mods);
  assert.equal(idx.prefixes['net.frozenblock.wilderwild'], 'wilderwild');
  assert.equal(idx.prefixes['com.zurrtum.create'], 'create');
  assert.equal(idx.prefixes['org.example.thing'], 'file:noid.jar');
  assert.equal(idx.prefixes['com.shaded.lib'], undefined, 'two mods ship it: no answer');
  assert.equal(idx.mixins['wilderwild.mixins.json'], 'wilderwild');
  const cached = JSON.parse(fs.readFileSync(path.join(cache, 'crash-packages.json'), 'utf8'));
  assert.equal(Object.keys(cached.jars).length, 3);
  fs.writeFileSync(a, 'no longer a jar'); // same sha1 given: the cache answers, the jar isn't read again
  const sha1 = Object.keys(cached.jars).find((k) => cached.jars[k].mixins.length);
  const again = await crashfiles.packageIndex(cache, [{ ...mods[0], sha1 }]);
  assert.equal(again.prefixes['net.frozenblock.wilderwild'], 'wilderwild');
});

test('diagnose: a game folder after a crash -> scrubbed answer with the files, found through the jar index', async () => {
  const root = tmpDir();
  const game = path.join(root, 'minecraft');
  fs.mkdirSync(path.join(game, 'crash-reports'), { recursive: true });
  fs.mkdirSync(path.join(game, 'mods'));
  const since = Date.now();
  const report = fs.readFileSync(path.join(FIX, 'fabric-stack-trace-packages', 'crash-report.txt'), 'utf8')
    .replace('---- Minecraft Crash Report ----', '---- Minecraft Crash Report ----\n// saved in C:\\Users\\alice\\AppData');
  fs.writeFileSync(path.join(game, 'crash-reports', 'crash-2026-12-21_10.00.00-client.txt'), report);
  fs.writeFileSync(path.join(game, 'mods', 'wilderwild.jar'), jarWith(['net/frozenblock/wilderwild/block/impl/SnowloggingUtils']));
  fs.writeFileSync(path.join(game, 'mods', 'create.jar'), jarWith(['com/zurrtum/create/AllBlocks']));
  const mods = [
    { ...mod('wilderwild', 'Wilder Wild'), path: path.join(game, 'mods', 'wilderwild.jar') },
    { ...mod('create', 'Create'), path: path.join(game, 'mods', 'create.jar') },
  ];
  const rec = await crashfiles.diagnose({ gameDir: game, since, output: ['[Junction] Launching 26.1.2 as alice', 'Setting user: alice'], exitCode: 1, mods, cacheDir: path.join(root, 'cache'), names: ['alice'], meta: { instanceName: 'Test', mcVersion: '26.1.2', loader: 'Fabric' } });
  assert.equal(rec.cause, 'stack-trace');
  assert.deepEqual(rec.modIds, ['wilderwild'], 'Fabric frames carry no mod id: only the jar index finds Wilder Wild');
  assert.equal(rec.files.crashReport, 'crash-reports/crash-2026-12-21_10.00.00-client.txt');
  assert.equal(rec.exitCode, 1);
  assert.ok(rec.at >= since);
  assert.ok(!JSON.stringify(rec).includes('alice'), 'nothing kept or shown names the user');
  assert.match(rec.summary, /Minecraft crash in Test/);
  assert.ok(fs.existsSync(path.join(root, 'cache', 'crash-packages.json')));
  // kept until a clean session
  await crashfiles.saveCrash(root, rec);
  assert.equal((await crashfiles.loadCrash(root)).cause, 'stack-trace');
  await crashfiles.clearCrash(root);
  assert.equal(await crashfiles.loadCrash(root), null);
});

test('diagnose: a high-confidence answer never opens the jars', async () => {
  const root = tmpDir();
  const game = path.join(root, 'minecraft');
  fs.mkdirSync(path.join(game, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(game, 'logs', 'latest.log'), fs.readFileSync(path.join(FIX, 'fabric-breaks', 'latest.log')));
  const rec = await crashfiles.diagnose({ gameDir: game, since: 0, exitCode: 1, mods: [{ ...mod('sodium', 'Sodium'), path: path.join(game, 'mods', 'missing.jar') }], cacheDir: path.join(root, 'cache') });
  assert.equal(rec.cause, 'incompatible-mods');
  assert.ok(!fs.existsSync(path.join(root, 'cache', 'crash-packages.json')));
});

// ---- what changed since the last good launch, and the suspect ranking (test/fixtures/crash-ranking) -----------------

const RANK = path.join(__dirname, 'fixtures', 'crash-ranking');
// A mod list entry and its snapshot from the short form the ranking fixtures use.
const listed = (m) => ({
  file: m.file || `mods/${m.modId}-${m.version}.jar`, fileName: `${m.modId}-${m.version}.jar`, modId: m.modId, title: m.title, versionName: m.version,
  sha1: m.sha1 || `sha-${m.modId}-${m.version}`, enabled: m.enabled !== false, source: m.source || 'modrinth', projectId: `p-${m.modId}`, versionId: `v-${m.modId}-${m.version}`, layer: m.layer || 'mine',
});

for (const name of fs.readdirSync(RANK).filter((f) => f.endsWith('.json'))) {
  const c = JSON.parse(fs.readFileSync(path.join(RANK, name), 'utf8'));
  test(`ranking: ${name.replace(/\.json$/, '')}`, () => {
    const mods = c.installed.map(listed);
    const changes = c.lastGood ? modchanges.diffMods(modchanges.snapshotMods(c.lastGood.map(listed)), modchanges.snapshotMods(mods)) : null;
    const r = analyzeCrash({ ...fixture(c.crash), mods, changes });
    const v = r.verdict;
    const e = c.expect;
    assert.equal(v.label, e.label, c.about);
    assert.equal(v.text, e.text, c.about);
    assert.equal(v.changeText, e.change, c.about);
    assert.deepEqual(r.suspects.map((x) => [x.modId, x.tier]), e.suspects, c.about);
    assert.deepEqual(v.others.map((x) => x.title), e.others, c.about);
    assert.deepEqual(v.fixes.map((f) => f.kind), e.lead, c.about);
    assert.equal(v.fixes[0].label, e.firstLabel, c.about);
    assert.equal(v.hunt, e.hunt, c.about);
    assert.ok(v.others.length <= 2);
  });
}

test('diffMods: updated, added, turned on, removed and turned off, matched by mod id across file names', () => {
  const s = (m) => modchanges.snapshotMods([listed(m)])[0];
  const prev = [
    s({ modId: 'sodium', title: 'Sodium', version: '0.6.1' }), s({ modId: 'iris', title: 'Iris', version: '1.8' }),
    s({ modId: 'jei', title: 'JEI', version: '19' }), s({ modId: 'ok', title: 'Same', version: '1' }),
    s({ modId: 'off', title: 'Was off', version: '1', enabled: false }), s({ modId: 'gone', title: 'Gone', version: '2' }),
  ];
  const now = [
    s({ modId: 'sodium', title: 'Sodium', version: '0.6.3' }), s({ modId: 'iris', title: 'Iris', version: '1.8', enabled: false }),
    s({ modId: 'ok', title: 'Same', version: '1' }), s({ modId: 'off', title: 'Was off', version: '1' }), s({ modId: 'new', title: 'New', version: '3' }),
    { ...s({ modId: 'jei', title: 'JEI', version: '19' }), fileName: 'jei-renamed.jar', file: 'mods/jei-renamed.jar' },
  ];
  const d = modchanges.diffMods(prev, now);
  assert.deepEqual(d.map((c) => [c.kind, c.modId]), [['updated', 'sodium'], ['added', 'new'], ['enabled', 'off'], ['removed', 'gone'], ['disabled', 'iris']], 'a renamed file with the same sha1 is no change');
  assert.equal(d[0].from, '0.6.1');
  assert.equal(d[0].to, '0.6.3');
  assert.equal(d[0].prev.versionId, 'v-sodium-0.6.1', 'Go back needs the old version');
  assert.equal(modchanges.diffMods(null, now), null, 'no good launch yet: nothing is known to have changed');
  assert.deepEqual(modchanges.diffMods(now, now), []);
  // Without mod ids: the project, then the file name. Without sha1: the version.
  const a = { ...s({ modId: 'x', title: 'X', version: '1' }), modId: null, sha1: null };
  const b = { ...a, version: '2', fileName: 'x-2.jar' };
  assert.deepEqual(modchanges.diffMods([a], [b]).map((c) => c.kind), ['updated']);
  const loose = { ...a, projectId: null };
  assert.deepEqual(modchanges.diffMods([loose], [{ ...loose, version: '2', fileName: 'other.jar' }]).map((c) => c.kind), ['added', 'removed']);
});

// ---- the real "Fabric API turned off" crash (Optimised vanilla): what changed, and what is shown -------------------------

/** The instance before (Fabric API on, Hotwire beta.4) and now (Fabric API off, Hotwire updated to beta.5). */
function fabricApiOff({ goodLaunch = true } = {}) {
  const base = [['almanac', 'Almanac'], ['betteradvancements', 'Better Advancements'], ['controlling', 'Controlling'], ['entityculling', 'Entity Culling'], ['lambdynlights', 'LambDynamicLights'],
    ['letmedespawn', 'Let Me Despawn'], ['mousetweaks', 'Mouse Tweaks'], ['opticore', 'Opticores'], ['particlerain', 'Particle Rain']].map(([modId, title]) => ({ modId, title, version: '1.0' }));
  const fapi = { modId: 'fabric-api', title: 'Fabric API', version: '0.170.0+26.4.1' };
  const lastGood = [...base, fapi, { modId: 'hotwire', title: 'Hotwire', version: '0.9.8.2-beta.4' }].map(listed);
  const installed = [...base, { ...fapi, enabled: false }, { modId: 'hotwire', title: 'Hotwire', version: '0.9.8.2-beta.5' }].map(listed);
  const changes = goodLaunch ? modchanges.diffMods(modchanges.snapshotMods(lastGood), modchanges.snapshotMods(installed)) : null;
  return { installed, changes, crash: analyzeCrash({ ...fixture('fabric-api-turned-off'), mods: installed, changes }) };
}

test('what changed: a mod switched off (a .disabled file) counts, read from the real mods folder', async () => {
  const { makeCtx, fabricJar } = require('./helpers');
  const { Instances } = require('../src/core/instances');
  const instances = new Instances(await makeCtx());
  const inst = await instances.create({ name: 'Fab', mcVersion: '26.4.1', loader: { type: 'fabric', version: '0.20.1' } });
  const dir = path.join(instances.gameDir(inst.id), 'mods');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fabric-api-0.170.0.jar'), fabricJar('fabric-api', 'Fabric API', '0.170.0'));
  fs.writeFileSync(path.join(dir, 'almanac.jar'), fabricJar('almanac', 'Almanac', '1.0'));
  const good = modchanges.snapshotMods(await instances.listContent(inst.id, 'mod'));
  fs.renameSync(path.join(dir, 'fabric-api-0.170.0.jar'), path.join(dir, 'fabric-api-0.170.0.jar.disabled'));
  const now = modchanges.snapshotMods(await instances.listContent(inst.id, 'mod'));
  assert.deepEqual(modchanges.diffMods(good, now).map((c) => [c.kind, c.modId, c.title]), [['disabled', 'fabric-api', 'Fabric API']]);
});

test('Fabric API turned off: the headline is that change and the fix turns it back on, not the Hotwire update', () => {
  const { changes, crash } = fabricApiOff();
  assert.deepEqual(changes.map((c) => [c.kind, c.modId]), [['updated', 'hotwire'], ['disabled', 'fabric-api']], 'both changes are in the diff');
  const v = crash.verdict;
  assert.equal(v.causeChange, true);
  assert.equal(v.changeText, 'This started after you turned off Fabric API.');
  assert.equal(v.sentence, '13 of your mods need Fabric API to start.');
  assert.equal(v.fixes[0].kind, 'enable');
  assert.equal(v.fixes[0].label, 'Turn Fabric API back on');
  assert.equal(v.suspect.modId, 'fabric-api');
});

test('a definite cause leaves unrelated changes out: no Hotwire suspect "updated since", no Go back', () => {
  const { crash } = fabricApiOff();
  assert.ok(!crash.verdict.fixes.some((f) => f.kind === 'rollback'), 'no Go back for an update that is not the cause');
  assert.ok(!crash.suspects.some((s) => s.modId !== 'fabric-api' && s.change), 'only the cause keeps its change');
  assert.ok(!crash.suspects.some((s) => s.tier === 'changed'), 'changed mods are not suspects of their own');
  assert.equal(crash.suspects.find((s) => s.modId === 'hotwire').why, 'named by the error');
  assert.deepEqual(crash.verdict.others, []);
  // The same crash without a good launch to compare with: still Fabric API, now "is turned off" with the same fix.
  const fresh = fabricApiOff({ goodLaunch: false }).crash.verdict;
  assert.equal(fresh.causeChange, false);
  assert.equal(fresh.text, 'Fabric API is turned off');
  assert.equal(fresh.fixes[0].label, 'Turn Fabric API back on');
});

test('names, not IDs: installed or known project names, Fabric API\'s modules folded in', () => {
  const { foldModId, modName } = require('../src/core/content/modnames');
  for (const id of ['fabric-api', 'fabric', 'fabric-api-base', 'fabric-resource-conditions-api-v1', 'fabric-networking-api-v1', 'fabric-renderer-indigo', 'Fabric-Command-API-v2']) assert.equal(foldModId(id), 'fabric-api', id);
  for (const id of ['fabric-language-kotlin', 'fabric-permissions-api-v0', 'fabricloader', 'sodium']) assert.notEqual(foldModId(id), 'fabric-api', id);
  assert.equal(modName('fabric-resource-conditions-api-v1'), 'Fabric API');
  assert.equal(modName('cloth-config'), 'Cloth Config API', 'a known library');
  assert.equal(modName('mymod', { mods: [{ modId: 'mymod', title: 'My Mod' }] }), 'My Mod', 'the installed title first');
  assert.equal(modName('tcdcommons', { logName: 'TCDCommons API' }), 'TCDCommons API', 'a name the loader printed');
  assert.equal(modName('tcdcommons', { logName: 'tcdcommons' }), 'tcdcommons', 'nothing better known: the ID');
  // In the Crash Assistant: the card, the chips and the summary all say Fabric API.
  const { crash } = fabricApiOff();
  assert.equal(crash.short, 'Fabric API is turned off');
  assert.ok(!/fabric-api|fabric-resource/.test(crashSummary(crash, {}).split('Lines from the logs:')[0]), 'Junction\'s own words have no raw IDs (the quoted log lines keep theirs)');
  assert.ok(crash.mods.some((m) => m.title === 'Dungeon Config'), 'a mod that is not installed keeps the name the log gave');
});

test('the last good launch is kept per instance', async () => {
  const dir = tmpDir();
  assert.equal(await modchanges.loadGoodLaunch(dir), null);
  await modchanges.saveGoodLaunch(dir, [listed({ modId: 'a', title: 'A', version: '1' })], 123);
  const g = await modchanges.loadGoodLaunch(dir);
  assert.equal(g.at, 123);
  assert.equal(g.mods[0].modId, 'a');
});

test('diagnose: passes what changed to the ranking and scrubs the verdict', async () => {
  const root = tmpDir();
  const game = path.join(root, 'minecraft');
  fs.mkdirSync(path.join(game, 'crash-reports'), { recursive: true });
  fs.writeFileSync(path.join(game, 'crash-reports', 'crash-2026-12-21_10.00.00-client.txt'), fs.readFileSync(path.join(FIX, 'unknown-watchdog', 'crash-report.txt')));
  const mods = [listed({ modId: 'sodium', title: 'Sodium', version: '0.6.3' })];
  const changes = modchanges.diffMods(modchanges.snapshotMods([listed({ modId: 'sodium', title: 'Sodium', version: '0.6.1' })]), modchanges.snapshotMods(mods));
  const rec = await crashfiles.diagnose({ gameDir: game, since: 0, exitCode: 1, mods, changes, meta: { instanceName: 'T' } });
  assert.equal(rec.verdict.text, 'Sodium');
  assert.equal(rec.verdict.changeText, 'This started after you updated Sodium 0.6.1 → 0.6.3.');
  assert.equal(rec.hadGoodLaunch, true);
  assert.match(rec.summary, /^Most likely cause: Sodium$/m);
  assert.match(rec.summary, /This started after you updated Sodium 0\.6\.1 → 0\.6\.3\./);
});

// ---- Find the culprit ---------------------------------------------------------------------------------------------

const huntMods = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ file: `mods/m${String(i).padStart(2, '0')}.jar`, title: `Mod ${i}`, enabled: true, layer: i < 3 ? 'pack' : 'mine', ...extra }));
/** Runs a hunt where `crashes(offSet)` says whether the game crashes with those mods off. */
function runHunt(state, crashes) {
  let s = state;
  let launches = 0;
  while (s.phase !== 'done') {
    launches++;
    assert.ok(launches <= 20, 'the hunt ends');
    s = culprit.answerHunt(s, crashes(new Set(s.offNow)));
  }
  return { s, launches };
}

test('hunt: finds the one mod that crashes the game, keeps it off and turns the rest back on', () => {
  for (const n of [1, 2, 3, 7, 20, 37]) {
    for (let k = 0; k < n; k++) {
      const start = culprit.startHunt({ mods: huntMods(n) });
      const bad = start.candidates[k];
      const { s, launches } = runHunt(start, (off) => !off.has(bad));
      assert.equal(s.result.culprit, bad, `n=${n} k=${k}`);
      assert.ok(launches <= start.rounds, `n=${n}: ${launches} launches, said about ${start.rounds}`);
      assert.deepEqual(s.offNow, [bad], 'only the culprit stays off');
      assert.deepEqual(culprit.restoreList(s).sort(), s.touched.filter((f) => f !== bad).sort());
      assert.ok(!culprit.restoreList(s).includes(bad));
    }
  }
});

test('hunt: the last check catches a crash that isn\'t one mod; Stop turns everything back on', () => {
  const start = culprit.startHunt({ mods: huntMods(8) });
  const { s } = runHunt(start, () => true); // crashes whatever is off
  assert.equal(s.result.culprit, null);
  assert.deepEqual(s.offNow, [], 'nothing stays off');
  assert.deepEqual(culprit.restoreList(s).sort(), [...s.touched].sort());
  const mid = culprit.answerHunt(start, false);
  assert.deepEqual(culprit.restoreList(mid).sort(), [...mid.touched].sort(), 'stopped halfway: every mod the hunt turned off');
});

test('hunt: libraries stay on, modpack mods are counted, already-off mods are left alone', () => {
  const mods = [...huntMods(6), { file: 'mods/off.jar', title: 'Off', enabled: false }];
  const s = culprit.startHunt({ mods, libraries: new Set(['mods/m05.jar']) });
  assert.equal(s.total, 5);
  assert.equal(s.libraries, 1);
  assert.equal(s.packMods, 3, 'the start dialog says how many modpack mods get turned off');
  assert.ok(!s.candidates.includes('mods/m05.jar') && !s.candidates.includes('mods/off.jar'));
  assert.equal(s.offNow.length, 3);
  assert.throws(() => culprit.startHunt({ mods: huntMods(1), libraries: new Set(['mods/m00.jar']) }), /no mods to test/);
  const next = culprit.answerHunt(s, true);
  const t = culprit.togglesBetween(s, next);
  assert.deepEqual(t.turnOn.sort(), s.offNow.sort(), 'crashed with these off: they are ruled out and go back on');
  assert.deepEqual(culprit.togglesBetween(null, s), { turnOff: s.offNow, turnOn: [] });
});

test('hunt: librariesOf finds the mods another switched-on mod requires (also inside a jar)', () => {
  const jar = (modId, deps = [], nested = []) => ({ fabric: [{ modId, name: modId, version: '1', deps: deps.map((d) => ({ modId: d, type: 'required' })) }], nested });
  const files = [
    { rel: 'mods/sodium.jar', jar: jar('sodium', ['fabric-api']) },
    { rel: 'mods/fabric-api.jar', jar: jar('fabric-api') },
    { rel: 'mods/addon.jar', jar: jar('addon', ['owo']) },
    { rel: 'mods/bundle.jar', jar: jar('bundle', [], [jar('owo')]) },
    { rel: 'mods/lonely.jar', jar: jar('lonely') },
    { rel: 'mods/unreadable.jar', jar: null },
  ];
  assert.deepEqual([...culprit.librariesOf(files, { loader: 'fabric', mcVersion: '1.21.1' })].sort(), ['mods/bundle.jar', 'mods/fabric-api.jar']);
});

test('hunt state is kept per instance', async () => {
  const dir = tmpDir();
  assert.equal(await culprit.loadHunt(dir), null);
  const s = culprit.startHunt({ mods: huntMods(4) });
  await culprit.saveHunt(dir, s);
  assert.deepEqual((await culprit.loadHunt(dir)).offNow, s.offNow);
  await culprit.clearHunt(dir);
  assert.equal(await culprit.loadHunt(dir), null);
});

/** A real instance with n mods. setMany switches files for real; after `left` files it throws, as if one were in use. */
async function huntInstance(n) {
  const ctx = await makeCtx();
  const instances = new Instances(ctx);
  const content = new ContentManager(ctx, instances, createSources(ctx));
  const inst = await instances.create({ name: 'Hunt', mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.16.10' } });
  const mods = huntMods(n);
  for (const m of mods) {
    const p = instances.contentPath(inst.id, m.file, true);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, fabricJar(path.basename(m.file, '.jar')));
  }
  const dir = tmpDir();
  const t = {
    dir, mods, left: Infinity, recovers: false,
    off: () => mods.map((m) => m.file).filter((f) => !fs.existsSync(instances.contentPath(inst.id, f, true))),
    setMany: async (files, enabled) => {
      for (const f of files) {
        if (t.left <= 0) { if (t.recovers) t.left = Infinity; throw new Error('EBUSY: a mod is in use'); }
        assert.ok(enabled || (await culprit.loadHunt(dir))?.touched.includes(f), `${f} is on record before it is turned off`);
        await content.setEnabledMany(inst.id, [f], enabled);
        t.left--;
      }
    },
  };
  return t;
}

test('hunt: a start that breaks off halfway leaves a record, and Stop turns every mod back on', async () => {
  const t = await huntInstance(8);
  t.left = 2; // two of four are off, then nothing works any more (the same on disk as Junction closing there)
  await assert.rejects(culprit.switchHunt(t.dir, null, culprit.startHunt({ mods: t.mods }), t.setMany), /in use/);
  assert.equal(t.off().length, 2);
  assert.equal((await culprit.loadHunt(t.dir)).switching, true);
  await assert.rejects(culprit.stopHunt(t.dir, t.setMany), /in use/);
  assert.ok(await culprit.loadHunt(t.dir), 'a failed Stop can be tried again');
  t.left = Infinity;
  await culprit.stopHunt(t.dir, t.setMany);
  assert.deepEqual(t.off(), []);
  assert.equal(await culprit.loadHunt(t.dir), null);
});

test('hunt: an answer that breaks off halfway leaves a record, and Stop turns every mod back on', async () => {
  for (const left of [2, 5]) { // while turning mods on, and while turning the next ones off
    const t = await huntInstance(8);
    const first = await culprit.switchHunt(t.dir, null, culprit.startHunt({ mods: t.mods }), t.setMany);
    assert.deepEqual(t.off(), first.offNow);
    const next = culprit.answerHunt(first, true); // four on, two others off
    t.left = left;
    await assert.rejects(culprit.switchHunt(t.dir, first, next, t.setMany), /in use/);
    const saved = await culprit.loadHunt(t.dir);
    assert.equal(saved.switching, true);
    assert.equal(saved.step, first.step, 'the answer did not count');
    assert.deepEqual([...saved.touched].sort(), [...next.touched].sort());
    assert.ok(t.off().length, 'some mods are off');
    t.left = Infinity;
    await culprit.stopHunt(t.dir, t.setMany);
    assert.deepEqual(t.off(), [], `stopped after ${left} switches`);
  }
});

test('hunt: when one switch fails and the mods can be put back, the test is where it was before', async () => {
  const t = await huntInstance(8);
  const start = culprit.startHunt({ mods: t.mods });
  Object.assign(t, { left: 2, recovers: true });
  await assert.rejects(culprit.switchHunt(t.dir, null, start, t.setMany), /in use/);
  assert.deepEqual(t.off(), []);
  assert.equal(await culprit.loadHunt(t.dir), null, 'no test was started');
  await culprit.switchHunt(t.dir, null, start, t.setMany);
  const next = culprit.answerHunt(start, true);
  t.left = 5;
  await assert.rejects(culprit.switchHunt(t.dir, start, next, t.setMany), /in use/);
  assert.deepEqual(t.off(), start.offNow);
  assert.deepEqual(await culprit.loadHunt(t.dir), start, 'the same question can be answered again');
  await culprit.switchHunt(t.dir, start, next, t.setMany);
  assert.deepEqual(t.off(), next.offNow);
  assert.deepEqual(await culprit.loadHunt(t.dir), next);
});

test('hunt card: an interrupted switch only offers Stop', () => {
  const hunt = { ...culprit.startHunt({ mods: huntMods(6) }), switching: true, lastExit: { crashed: true, killed: false, at: Date.now() } };
  const { page } = cardPage(null, {}, hunt);
  assert.match(page.all('.hunt-card')[0].textContent, /The test was interrupted/);
  assert.deepEqual(page.all('.crash-lead button').map((b) => b.textContent), ['Stop and turn everything back on']);
});

// ---- the card in the Logs tab (the real renderer code on test/fakedom.js) --------------------------------------------

function cardPage(crash, extraCalls = {}, hunt = null) {
  const asked = [];
  const copied = [];
  const went = [];
  const played = [];
  const plainCopy = (a) => JSON.parse(JSON.stringify(a)); // objects made inside the page come from another realm
  const page = openPage(['helpers.js', 'dialogs.js', 'instance.js'], {
    call: async (channel, ...args) => { asked.push([channel, ...args]); if (extraCalls[channel]) return extraCalls[channel](...args); return null; },
    globals: { state: { view: 'library', params: {}, running: new Map(), logListeners: new Map() }, go: (...a) => went.push(plainCopy(a)), play: (inst) => played.push(inst), navigator: { clipboard: { writeText: (t) => copied.push(t) } }, CSS: { escape: (s) => s }, matchMedia: () => ({ matches: false }) },
  });
  page.run('globalThis.__box = h("div", { class: "crash-box", "data-inst": "i1" }); document.querySelector("#view").append(__box);');
  page.run(`showCrash(__box, 'i1', ${JSON.stringify(crash)}, ${JSON.stringify(hunt)})`);
  return { page, asked, copied, went, played };
}

test('Crash Assistant card: title, explanation, mods, fix buttons, copy, dismiss', async () => {
  const crash = analyzeCrash({ ...fixture('kubejs-incompatible-mod'), mods: [mod('letmedespawn', 'Let Me Despawn')] });
  const { page, asked, copied } = cardPage({ ...crash, at: Date.now(), files: { crashReport: 'crash-reports/c.txt' }, summary: 'the summary' });
  const text = page.all('.crash-card')[0].textContent;
  assert.match(text, /Crash Assistant/);
  assert.ok(text.includes(crash.verdict.sentence), 'one sentence under the headline');
  assert.match(text, /Very likely/);
  assert.deepEqual(page.all('.crash-mods .badge').map((b) => b.textContent), ['Let Me Despawn'], 'the mods as chips');
  await page.button('Turn off Let Me Despawn').click();
  await page.settle();
  assert.deepEqual(asked.find((a) => a[0] === 'content:toggle'), ['content:toggle', 'i1', 'mods/letmedespawn.jar', false]);
  assert.match(page.button('Turned off').textContent, /Turned off/);
  await page.button('Open crash report').click();
  await page.settle();
  assert.ok(asked.some((a) => a[0] === 'crash:openReport' && a[1] === 'i1'));
  await page.button('Copy summary').click();
  assert.deepEqual(copied, ['the summary']);
  await page.all('.crash-x')[0].click();
  await page.settle();
  assert.ok(asked.some((a) => a[0] === 'crash:dismiss'));
  assert.equal(page.all('.crash-card').length, 0);
});

test('Crash Assistant card: Find the missing mod, raise memory, open a config file', async () => {
  const missing = analyzeCrash({ ...fixture('fabric-missing-dependency'), mods: [mod('betterstats', 'Better Statistics Screen')] });
  let t = cardPage({ ...missing, files: {} });
  assert.equal(t.page.all('button').filter((b) => /Open crash report/.test(b.textContent)).length, 0, 'no report button without a report');
  await t.page.button('Find tcdcommons').click();
  await t.page.settle();
  assert.deepEqual(t.went[0], ['browse', { instanceId: 'i1', type: 'mod', query: 'tcdcommons' }]);
  t = cardPage({ ...analyzeCrash(fixture('out-of-memory')), files: {} });
  await t.page.button('Raise memory').click();
  await t.page.settle();
  assert.deepEqual(t.went[0], ['instance', { id: 'i1', tab: 'settings' }]);
  t = cardPage({ ...analyzeCrash({ ...fixture('constructed-broken-config'), mods: [] }), files: {} });
  await t.page.button('Open config file').click();
  await t.page.settle();
  assert.ok(t.asked.some((a) => a[0] === 'crash:openConfig' && a[2] === 'config/create-client.toml'));
  t = cardPage({ ...analyzeCrash(fixture('unknown-watchdog')), files: {} });
  assert.match(t.page.all('.crash-card')[0].textContent, /The most relevant error lines/);
});

test('Crash Assistant card: the verdict line comes first, with what changed and the buttons right under it', async () => {
  const mods = [listed({ modId: 'sodium', title: 'Sodium', version: '0.6.3' }), listed({ modId: 'twilightforest', title: 'The Twilight Forest', version: '4.8.3345' })];
  const changes = modchanges.diffMods(modchanges.snapshotMods([listed({ modId: 'sodium', title: 'Sodium', version: '0.6.1' }), mods[1]]), modchanges.snapshotMods(mods));
  const crash = analyzeCrash({ ...fixture('neoforge-stack-trace'), mods, changes });
  const t = cardPage({ ...crash, files: {} }, { 'crash:rollback': async () => ({ restored: 1 }), 'inst:get': async (id) => ({ id }) });
  const card = t.page.all('.crash-card')[0];
  const kids = card.querySelector('.grow').children.map((c) => c.className || c.tagName);
  assert.deepEqual(kids.slice(0, 5), ['crash-head', 'crash-verdict', 'crash-change small', 'small crash-why', 'row wrap crash-fixes crash-lead'], 'verdict, what changed, one sentence, then the button');
  // Sodium changed since the last good launch: it ranks above The Twilight Forest, which is only in the stack trace.
  assert.equal(card.querySelector('.crash-verdict').textContent, 'Most likely cause: Sodium');
  assert.equal(card.querySelector('.crash-change').textContent, 'This started after you updated Sodium 0.6.1 → 0.6.3.');
  assert.deepEqual(t.page.all('.crash-lead button').map((b) => b.textContent), ['Go back to 0.6.1'], 'one main button');
  assert.match(t.page.all('.crash-lead button')[0].className, /primary/);
  assert.match(card.textContent, /Other suspects/);
  assert.match(card.textContent, /The Twilight Forest · in the stack trace/);
  await t.page.all('.crash-lead button')[0].click();
  await t.page.settle();
  const rb = t.asked.find((a) => a[0] === 'crash:rollback');
  assert.equal(rb[2], 'mods/sodium-0.6.3.jar');
  assert.equal(rb[3].versionId, 'v-sodium-0.6.1', 'the old version from the snapshot');
  // The other suspect's "Disable it and try again": turned off, then Play.
  await t.page.all('.crash-others button')[0].click();
  await t.page.settle();
  assert.deepEqual(t.asked.find((a) => a[0] === 'content:toggle'), ['content:toggle', 'i1', 'mods/twilightforest-4.8.3345.jar', false]);
  assert.deepEqual(t.played.map((i) => i.id), ['i1']);
});

test('Crash Assistant card: an older saved crash without a verdict still opens with one', () => {
  const { verdict: _v, suspects: _s, ...old } = analyzeCrash({ ...fixture('fabric-breaks'), mods: [mod('sodium', 'Sodium'), mod('iris', 'Iris Shaders')] });
  const t = cardPage({ ...old, files: {} });
  assert.equal(t.page.all('.crash-verdict')[0].textContent, 'Cause: Sodium and Iris Shaders clash');
});

test('Find the culprit: start dialog names the modpack mods, then each step asks "Did it crash?"', async () => {
  const crash = analyzeCrash({ ...fixture('unknown-watchdog'), mods: [] });
  let hunt = culprit.startHunt({ mods: huntMods(6) });
  const t = cardPage({ ...crash, files: {} }, {
    'hunt:preview': async () => ({ total: 6, libraries: 1, packMods: 3, rounds: 4, packName: 'All the Mods' }),
    'hunt:start': async () => hunt,
    'hunt:get': async () => hunt,
    'crash:get': async () => crash,
    'hunt:answer': async () => { hunt = culprit.answerHunt(hunt, true); return hunt; },
  });
  assert.equal(t.page.all('.crash-verdict')[0].textContent, 'Cause: Not found in the logs');
  t.page.all('.crash-lead button')[0].click(); // not awaited: it waits for the dialog's answer
  await t.page.settle();
  const dialog = t.page.text();
  assert.match(dialog, /about 4 launches/);
  assert.match(dialog, /3 of the mods in question belong to the modpack All the Mods\. They are only turned off for the test, never removed or changed/);
  await t.page.button('Start').click();
  await t.page.settle();
  assert.ok(t.asked.some((a) => a[0] === 'hunt:start'));
  assert.match(t.page.all('.hunt-card')[0].textContent, /3 of 6 mods are off for this test/);
  // After a test session: Did it crash?
  hunt = { ...hunt, lastExit: { crashed: true, killed: false, at: Date.now() } };
  t.page.run(`showCrash(__box, 'i1', null, ${JSON.stringify(hunt)})`);
  const card = t.page.all('.hunt-card')[0];
  assert.match(card.textContent, /Did it crash\?.*Junction saw a crash/);
  assert.match(t.page.button('Yes, it crashed').className, /primary/, 'Junction\'s guess is the main button');
  await t.page.button('Yes, it crashed').click();
  await t.page.settle();
  assert.deepEqual(t.asked.find((a) => a[0] === 'hunt:answer'), ['hunt:answer', 'i1', true]);
  assert.match(t.page.all('.hunt-card')[0].textContent, /Step 2 of about/);
  // Found it.
  const done = { ...hunt, phase: 'done', offNow: ['mods/m04.jar'], result: { culprit: 'mods/m04.jar', file: 'mods/m04.jar', title: 'Mod 4', layer: 'mine' } };
  t.page.run(`showCrash(__box, 'i1', null, ${JSON.stringify(done)})`);
  assert.match(t.page.all('.hunt-card')[0].textContent, /Found it: Mod 4.*It stays off and every other mod is back on/);
});
