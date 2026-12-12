'use strict';
// Measuring memory from Java's GC log: the launch flags per Java version, reading real logs (Java 8 and 21, normal / out of
// memory / plenty of room), the per-session summary, the recommendation built from it, and the jar-size estimate.
// The logs in fixtures/gclogs (*.gc.txt: .log is git-ignored) were written by Junction's own runtimes (8u51, 21.0.13) with exactly the flags gcLogArgs() gives.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../src/core/gclog');
const R = require('../src/core/memrec');
const { buildLaunchArgs } = require('../src/core/minecraft/launch');
const { makeCtx } = require('./helpers');

const GB = 1024;
const log = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'gclogs', name), 'utf8');

test('GC logging flags fit each Java Junction can launch, and are skipped when they would not', () => {
  assert.deepEqual(G.gcLogArgs(8), ['-Xloggc:logs/junction-gc.log', '-XX:+PrintGCDetails', '-XX:+PrintGCTimeStamps', '-XX:+UseGCLogFileRotation', '-XX:NumberOfGCLogFiles=2', '-XX:GCLogFileSize=8M']);
  for (const j of [17, 21, 25]) assert.deepEqual(G.gcLogArgs(j), ['-Xlog:gc:file=logs/junction-gc.log:uptime,level,tags:filecount=2,filesize=8m']);
  assert.deepEqual(G.gcLogArgs(7), [], 'older than Java 8: unknown flags would stop it from starting');
  assert.deepEqual(G.gcLogArgs(null), [], 'Java version unknown');
  assert.deepEqual(G.gcLogArgs(17, { vendor: 'openjdk version "17" · Eclipse OpenJ9 VM' }), [], 'OpenJ9 has other flags');
  assert.deepEqual(G.gcLogArgs(21, { userArgs: '-XX:+UseZGC -Xlog:gc*:file=mine.log' }), [], 'their own GC logging stays theirs');
  assert.deepEqual(G.gcLogArgs(8, { userArgs: '-verbose:gc' }), []);
  for (const a of [...G.gcLogArgs(8), ...G.gcLogArgs(21)]) assert.doesNotMatch(a, /[A-Za-z]:[\\/]/, 'relative path: a drive letter would clash with -Xlog\'s colons');
});

test('the flags reach the command line before the main class', async () => {
  const ctx = await makeCtx();
  const version = { id: '1.12.2', mainClass: 'net.minecraft.client.main.Main', minecraftArguments: '--username ${auth_player_name}' };
  const args = buildLaunchArgs(ctx, { memoryMax: 4096 }, { version, files: { libraries: [], clientJar: '/c.jar', nativesDir: '/n' } },
    { name: 'a', uuid: 'b', accessToken: 'c', userType: 'legacy' }, '/game', '/assets', { extraJvmArgs: G.gcLogArgs(8) });
  const main = args.indexOf('net.minecraft.client.main.Main');
  assert.ok(args.indexOf('-Xloggc:logs/junction-gc.log') > -1 && args.indexOf('-Xloggc:logs/junction-gc.log') < main);
  assert.ok(args.indexOf('-Xmx4096M') < args.indexOf('-Xloggc:logs/junction-gc.log'));
  const plain = buildLaunchArgs(ctx, {}, { version, files: { libraries: [], clientJar: '/c.jar', nativesDir: '/n' } }, { name: 'a', uuid: 'b', accessToken: 'c', userType: 'legacy' }, '/game', '/assets');
  assert.ok(!plain.some((a) => /gc/i.test(a) && a.startsWith('-X')), 'nothing added unless asked');
});

test('reads Java 8 logs: Parallel, out of memory, G1 (sizes on a later line)', () => {
  const p = G.parseGcLog(log('java8-parallel.gc.txt'));
  assert.equal(p.format, 'legacy');
  assert.equal(p.maxHeapMB, 128, 'from the CommandLine flags line');
  assert.equal(p.peakAfterOldMB, 34, 'the most still in use after a full collection');
  assert.equal(p.oldCollections, 4);
  assert.equal(p.pressureCollections, 3, 'the System.gc() one is not pressure');
  const oom = G.parseGcLog(log('java8-parallel-oom.gc.txt'));
  assert.equal(oom.maxHeapMB, 64);
  assert.equal(oom.peakAfterOldMB, 50, 'nearly full after cleaning up');
  assert.equal(oom.pressureCollections, 12);
  const g1 = G.parseGcLog(log('java8-g1.gc.txt'));
  assert.equal(g1.collections, 7, 'G1 young + mixed pauses, each counted once although Full GC also prints a Heap: line');
  assert.equal(g1.oldCollections, 3);
  assert.equal(g1.pressureCollections, 0, 'G1 mixed collections are routine');
  assert.equal(g1.peakAfterOldMB, 4);
});

test('reads Java 21 logs: G1, out of memory, ZGC', () => {
  const p = G.parseGcLog(log('java21-g1.gc.txt'));
  assert.equal(p.format, 'unified');
  assert.equal(p.peakAfterOldMB, 27);
  assert.equal(p.peakAfterAnyMB, 56);
  assert.equal(p.pressureCollections, 0);
  assert.ok(p.spanS > 4);
  const oom = G.parseGcLog(log('java21-g1-oom.gc.txt'));
  assert.equal(oom.peakAfterOldMB, 59, 'the heap of 64 MB stayed full');
  assert.equal(oom.pressureCollections, 15);
  const z = G.parseGcLog(log('java21-zgc.gc.txt'));
  assert.equal(z.peakAfterOldMB, 48, 'ZGC "164M(64%)->48M(19%)"');
  assert.equal(z.oldCollections, 6, 'start lines without sizes are not collections');
  assert.equal(z.pressureCollections, 0);
  assert.deepEqual(G.parseGcLog(''), { format: null, collections: 0, oldCollections: 0, pressureCollections: 0, peakAfterOldMB: null, peakAfterAnyMB: null, pauseMs: 0, spanS: 0, maxHeapMB: null, fullAfterMB: [] });
});

test('a session summary: normal, out of memory, full collections near the limit, too short', () => {
  const s = G.sessionSummary(G.parseGcLog(log('java21-g1.gc.txt')), { minutes: 42, xmxMB: 128, javaMajor: 21, jarMB: 10, at: 1 });
  assert.deepEqual(s, { at: 1, minutes: 42, xmxMB: 128, javaMajor: 21, jarMB: 10, peakMB: 27, basis: 'old', collections: 13, oldPerMin: 0, pauseShare: 0, oom: false, oomKind: null, tightFulls: 0, short: null });
  const oomLog = G.parseGcLog(log('java21-g1-oom.gc.txt'));
  const oom = G.sessionSummary(oomLog, { minutes: 10, xmxMB: 64, oom: 'Java heap space' });
  assert.equal(oom.oom, true);
  assert.equal(oom.short, 'oom');
  assert.equal(G.shortText(oom), 'it ran out of memory (Java heap space)');
  const walls = G.sessionSummary(oomLog, { minutes: 10, xmxMB: 64 });
  assert.equal(walls.short, 'full-gcs', 'no error seen, but full collections kept leaving the 64 MB heap over 85 % full');
  assert.ok(walls.tightFulls >= 3);
  assert.match(G.shortText(walls), /^full collections freed little \d+ times$/);
  assert.equal(G.sessionSummary(G.parseGcLog(log('java21-g1.gc.txt')), { minutes: 2, xmxMB: 128 }), null, 'under 3 minutes says too little');
  const early = G.sessionSummary(null, { minutes: 1.5, xmxMB: 4096, oom: true });
  assert.equal(early.oom, true, 'running out while loading is kept even when short');
  assert.equal(early.peakMB, null);
  assert.ok(G.OOM_LINE.test('Exception in thread "main" java.lang.OutOfMemoryError: Java heap space'));
  assert.ok(!G.OOM_LINE.test('java.lang.OutOfMemoryError: Metaspace'), 'not a heap problem: more -Xmx would not help');
  let list = [];
  for (let i = 0; i < 7; i++) list = G.addSession(list, { at: i });
  assert.deepEqual(list.map((x) => x.at), [2, 3, 4, 5, 6], 'the last five');
});

test('the log is cleared before a launch and read back in order, rotated parts included', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junction-gc-'));
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.writeFileSync(path.join(dir, 'logs', 'junction-gc.log.0.current'), 'old session');
  fs.writeFileSync(path.join(dir, 'logs', 'latest.log'), 'the game\'s own log');
  await G.clearGcLog(dir);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'logs')), ['latest.log'], 'only Junction\'s own file goes');
  fs.writeFileSync(path.join(dir, 'logs', 'junction-gc.log.0'), 'first part\n');
  const later = Date.now() / 1000 + 5;
  fs.writeFileSync(path.join(dir, 'logs', 'junction-gc.log.1.current'), 'second part\n');
  fs.utimesSync(path.join(dir, 'logs', 'junction-gc.log.1.current'), later, later);
  assert.match(await G.readGcLog(dir), /^first part\n\nsecond part/);
});

// ---- the recommendation

const sess = (peakMB, xmxMB, extra = {}) => ({ peakMB, xmxMB, basis: 'old', minutes: 30, oom: false, ...extra });

test('after two sessions: the measured need plus about 30 %, rounded to 512 MB', () => {
  const one = R.recommend({ mods: 120, jarMB: 300, sessions: [sess(4000, 8192)], totalMB: 32 * GB });
  assert.equal(one.source, 'estimate', 'one session is not enough');
  const r = R.recommend({ mods: 120, jarMB: 300, sessions: [sess(4000, 8192), sess(4500, 8192)], totalMB: 32 * GB });
  assert.equal(r.source, 'measured');
  assert.equal(r.mb, 6 * GB, '4500 MB x 1.3 = 5850 -> 6 GB');
  assert.equal(r.label, 'Measured from your last 2 sessions');
  assert.match(r.reason, /^Recommended 6 GB · used up to 4\.39 GB after cleanup, plus room to spare · your PC has 32 GB$/);
});

test('ran out of memory or nearly full after cleanup: suggests more; plenty of room: less', () => {
  const oom = R.recommend({ mods: 300, sessions: [sess(3900, 4096, { oom: true }), sess(3800, 4096)], totalMB: 32 * GB });
  assert.equal(oom.mb, 5 * GB, 'a quarter more than the 4 GB it had (and at least 1 GB more)');
  assert.ok(oom.measured.more);
  assert.match(oom.reason, /it ran out of memory \(Java heap space\), so more/);
  const full = R.recommend({ mods: 300, sessions: [sess(5400, 6144), sess(4000, 6144)], totalMB: 32 * GB });
  assert.equal(full.mb, 7.5 * GB, '88 % full after cleanup');
  assert.match(full.reason, /after cleanup it was still 88 % full, so more/);
  const walls = R.recommend({ mods: 300, sessions: [sess(4000, 6144, { short: 'full-gcs', tightFulls: 4 }), sess(4000, 6144, { short: null })], totalMB: 32 * GB });
  assert.match(walls.reason, /full collections freed little 4 times, so more/);
  const busy = R.recommend({ mods: 300, sessions: [sess(3000, 6144, { short: null, collections: 9000, pauseShare: 0.02 }), sess(3000, 6144, { short: null })], totalMB: 32 * GB });
  assert.equal(busy.mb, 4 * GB, 'many collections alone are normal: need + 30 %');
  assert.equal(busy.measured.more, false);
  const roomy = R.recommend({ mods: 40, sessions: [sess(1500, 8192), sess(1800, 8192)], totalMB: 32 * GB });
  assert.equal(roomy.mb, 2.5 * GB, '1800 x 1.3 = 2340 -> 2.5 GB');
  assert.ok(roomy.measured.less);
  assert.match(roomy.reason, /never used more than half of what it had, so less/);
  const tiny = R.recommend({ mods: 0, sessions: [sess(400, 2048), sess(500, 2048)], totalMB: 32 * GB });
  assert.equal(tiny.mb, 2 * GB, 'never under 2 GB');
});

test('the measured amount stays inside the pack\'s own range and what the PC can spare', () => {
  const pack = { minMB: 6 * GB, maxMB: 10 * GB };
  assert.equal(R.recommend({ pack, sessions: [sess(2000, 8192), sess(2200, 8192)], totalMB: 32 * GB }).mb, 6 * GB, 'not under the pack\'s minimum');
  const high = R.recommend({ pack, sessions: [sess(9000, 12288), sess(9500, 12288)], totalMB: 32 * GB, name: 'Big Pack' });
  assert.equal(high.mb, 10 * GB, 'not over the pack\'s maximum');
  assert.match(high.reason, /Big Pack allows up to 10 GB · needs at least 6 GB/);
  const odd = R.recommend({ pack: { maxMB: 12512 }, sessions: [sess(11000, 14000), sess(11000, 14000)], totalMB: 32 * GB });
  assert.equal(odd.mb % 512, 0, 'a pack maximum that is not a whole step is rounded down');
  assert.ok(odd.mb <= 12512);
  const pc8 = R.recommend({ mods: 200, sessions: [sess(3900, 4096, { oom: true }), sess(3900, 4096)], totalMB: 8 * GB });
  assert.equal(pc8.mb, 4 * GB, 'an 8 GB PC can spare 4 GB');
  assert.equal(pc8.pcShort, true);
  assert.match(pc8.reason, /this PC can't give more/);
  // The pack's in-game warning range still applies to a measured amount.
  assert.ok(R.checkAllocation({ memoryMode: 'custom', memoryMax: 12 * GB }, high, 4096));
});

test('sessions from before a big change in the mods are left out; Custom is never changed', () => {
  const sessions = [sess(6000, 8192, { jarMB: 900 }), sess(6200, 8192, { jarMB: 920 })];
  assert.equal(R.recommend({ mods: 50, jarMB: 150, sessions, totalMB: 32 * GB }).source, 'estimate', 'from 900 MB of mods to 150 MB: measure again');
  assert.equal(R.recommend({ mods: 300, jarMB: 950, sessions, totalMB: 32 * GB }).source, 'measured', 'a few mods more is the same game');
  const rec = R.recommend({ mods: 300, sessions, totalMB: 32 * GB });
  assert.equal(R.effectiveMB({ memoryMode: 'custom', memoryMax: 4096 }, rec, 2048), 4096, 'Custom keeps its own amount');
  assert.equal(R.effectiveMB({ memoryMode: 'default' }, rec, 2048), 2048, 'Global default keeps the default');
  assert.equal(R.effectiveMB({ memoryMode: 'recommended' }, rec, 2048), rec.mb);
});

test('from a real log to a recommendation', () => {
  const s1 = G.sessionSummary(G.parseGcLog(log('java8-parallel.gc.txt')), { minutes: 20, xmxMB: 128 });
  const s2 = G.sessionSummary(G.parseGcLog(log('java21-g1.gc.txt')), { minutes: 20, xmxMB: 128 });
  const r = R.recommend({ sessions: [s1, s2], totalMB: 16 * GB });
  assert.equal(r.source, 'measured');
  assert.equal(r.mb, 2 * GB, '34 MB used: the 2 GB floor');
  assert.ok(r.measured.less);
});

// ---- the first guess, before anything was measured

test('the estimate uses the size of the mod jars, with the count as fallback', () => {
  const est = (o) => R.estimateMB({ mods: 100, ...o });
  assert.equal(R.estimateMB({ mods: 0, jarMB: 0 }), 3 * GB, 'vanilla');
  assert.equal(est({ jarMB: 176 }), 4 * GB, 'Fabulously Optimized-sized');
  assert.equal(est({ jarMB: 450 }), 6 * GB);
  assert.equal(est({ jarMB: 865 }), 8 * GB, 'ATM11-sized');
  assert.equal(est({ jarMB: 1250 }), 10 * GB, 'Prominence II-sized');
  assert.equal(est({ jarMB: 1600 }), 12 * GB);
  assert.equal(R.estimateMB({ mods: 160, jarMB: 884 }), 8 * GB, '160 big content mods: more than the count would say');
  assert.equal(R.estimateMB({ mods: 120 }), 6 * GB, 'no sizes: the count table');
  assert.equal(R.estimateMB({ mods: 120, jarMB: 900 }), 8 * GB, 'with sizes, the same count can mean more');
  assert.equal(est({ jarMB: 176, hiResPx: 128 }), 5 * GB, '128x resource pack');
  assert.equal(est({ jarMB: 176, hiResPx: 512 }), 6 * GB, '256x and higher');
  assert.equal(est({ jarMB: 176, hiResPx: 64 }), 4 * GB);
  assert.equal(est({ jarMB: 176, shaders: 2 }), 5 * GB);
  assert.equal(R.packResolution('Faithful 128x.zip'), 128);
  assert.equal(R.packResolution('Stay True 32x32 v2.zip'), 32);
  assert.equal(R.packResolution('Realistic.zip', 500 * 1024 * 1024), 256, 'no size in the name: a 500 MB pack is high resolution');
  assert.equal(R.packResolution('Pack 1.21.zip'), 0);
});

test('scanning an instance: jar sizes, turned-off mods, shaders and the resource packs in use', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junction-scan-'));
  const put = (rel, bytes) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), Buffer.alloc(bytes)); };
  put('mods/a.jar', 3 * 1048576);
  put('mods/b.jar', 2 * 1048576);
  put('mods/off.jar.disabled', 50 * 1048576);
  put('shaderpacks/Complementary.zip', 10);
  put('shaderpacks/readme.txt', 10);
  put('resourcepacks/Faithful 128x.zip', 10);
  put('resourcepacks/Huge 512x.zip', 10);
  fs.writeFileSync(path.join(dir, 'options.txt'), 'version:3955\nresourcePacks:["vanilla","file/Faithful 128x.zip"]\nlang:en_us\n');
  assert.deepEqual(await R.scanInstance(dir), { mods: 2, jarMB: 5, shaders: 1, hiResPx: 128 }, 'the 512x pack is not turned on');
  fs.unlinkSync(path.join(dir, 'options.txt'));
  assert.equal((await R.scanInstance(dir)).hiResPx, 0, 'never started: no resource pack in use yet');
  const r = R.recommend({ ...(await R.scanInstance(dir)), totalMB: 32 * GB });
  assert.equal(r.label, "Junction's estimate (5 MB of mods, shaders) · 0 of 2 sessions measured");
  assert.equal(r.reason, 'Recommended 5 GB · your PC has 32 GB');
});

test('the source line says what the estimate is from, and how far measuring is', () => {
  const rec = (o) => R.recommend({ totalMB: 32 * GB, ...o });
  assert.equal(R.estimateBasis({ mods: 345, jarMB: 1126, shaders: 2 }), '1.1 GB of mods, shaders', 'the size the number comes from, not the count');
  assert.equal(R.estimateBasis({ mods: 345 }), '345 mods', 'no sizes known: the count it used instead');
  assert.equal(R.estimateBasis({ mods: 1, jarMB: 0.2 }), '1 MB of mods');
  assert.equal(R.estimateBasis({ mods: 0, jarMB: 0, hiResPx: 256 }), 'vanilla, a 256x resource pack');
  assert.equal(rec({ mods: 345, jarMB: 1126, shaders: 1 }).label, "Junction's estimate (1.1 GB of mods, shaders) · 0 of 2 sessions measured");
  const one = [sess(3000, 6144, { jarMB: 1126 })];
  assert.equal(rec({ mods: 345, jarMB: 1126, sessions: one }).label, "Junction's estimate (1.1 GB of mods) · 1 of 2 sessions measured");
  assert.equal(rec({ mods: 345, jarMB: 200, sessions: one }).label, "Junction's estimate (200 MB of mods) · 0 of 2 sessions measured", 'a session from before a big change does not count');
  assert.equal(rec({ mods: 345, sessions: [sess(null, 6144, { oom: true })] }).label, "Junction's estimate (345 mods) · 0 of 2 sessions measured", 'a crash while loading measured nothing');
  assert.equal(rec({ pack: { minMB: 4096 }, sessions: one }).label, "From the pack's settings · 1 of 2 sessions measured");
  assert.equal(rec({ mods: 345, sessions: [sess(3000, 6144), sess(3100, 6144)] }).label, 'Measured from your last 2 sessions', 'no progress once measured');
  assert.equal(R.sessionsMeasured([sess(1, 2), sess(1, 2), sess(1, 2)]), 2);
  const r = rec({ mods: 345, jarMB: 1126, sessions: one });
  assert.equal(r.basis, "Junction's estimate (1.1 GB of mods)", 'Settings → Memory shows the source and the progress on two lines');
  assert.equal(r.progress, '1 of 2 sessions measured');
  assert.equal(rec({ mods: 345, sessions: [sess(3000, 6144), sess(3100, 6144)] }).progress, null);
});

// ---- after the game closes: from the log to instance.json (Dec 2026: a 21-minute session was read fine, but
// instances.update() keeps only the fields it knows and memSessions was not one of them, so nothing was ever saved)

const { Instances } = require('../src/core/instances');
const { ErrorLog } = require('../src/core/errorlog');

test('a measured session is saved in instance.json, and two of them make the recommendation', async () => {
  const ctx = await makeCtx();
  const instances = new Instances(ctx);
  const inst = await instances.create({ name: 'Big pack', mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.265' } });
  const gameDir = instances.gameDir(inst.id);
  for (let i = 0; i < 2; i++) {
    await G.clearGcLog(gameDir);
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'gclogs', 'java21-g1.gc.txt'), path.join(gameDir, 'logs', 'junction-gc.log'));
    const { session, why } = await G.finishSession(gameDir, { minutes: 21, xmxMB: 128, javaMajor: 21, jarMB: 900 });
    assert.match(why, /^measured: 21 min, up to 27 MB in use after cleanup of 128 MB \(21 %\), 13 collections, paused under 0\.1 % of the time; no sign of running short$/);
    const cur = await instances.get(inst.id);
    await instances.update(inst.id, { playtimeMs: (cur.playtimeMs || 0) + 21 * 60000, memSessions: G.addSession(cur.memSessions, session) });
  }
  const saved = await instances.get(inst.id);
  assert.equal(saved.memSessions?.length, 2, 'instances.update must keep memSessions');
  assert.equal(saved.memSessions[1].peakMB, 27);
  const again = JSON.parse(fs.readFileSync(path.join(instances.instDir(inst.id), 'instance.json'), 'utf8'));
  assert.equal(again.memSessions.length, 2, 'on disk too');
  assert.equal(R.recommend({ mods: 300, jarMB: 900, sessions: saved.memSessions, totalMB: 32 * GB }).source, 'measured');
});

test('a session that is not measured always says why', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junction-gcwhy-'));
  await G.clearGcLog(dir);
  const base = { minutes: 21, xmxMB: 8192, javaMajor: 21 };
  assert.deepEqual(await G.finishSession(dir, base), { session: null, why: 'not measured: no GC log was written' });
  const off = await G.finishSession(dir, { ...base, logging: false, notLogged: 'the JVM arguments already turn on GC logging' });
  assert.equal(off.why, 'not measured: GC logging was off (the JVM arguments already turn on GC logging)');
  fs.writeFileSync(path.join(dir, 'logs', 'junction-gc.log'), '[0.006s][info][gc] Using G1\n');
  assert.equal((await G.finishSession(dir, base)).why, 'not measured: the GC log has no collections');
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'gclogs', 'java21-g1.gc.txt'), path.join(dir, 'logs', 'junction-gc.log'));
  assert.equal((await G.finishSession(dir, { ...base, minutes: 2.2 })).why, 'not measured: played 2.2 min, under 3 minutes says too little');
  const oom = await G.finishSession(dir, { ...base, minutes: 1, oom: true });
  assert.equal(oom.session.oom, true);
  assert.match(oom.why, /under 3 minutes says too little; kept because it ran out of memory$/);
  assert.deepEqual(G.gcLogPlan(null), { args: [], why: 'the Java version is unknown' });
  assert.equal(G.gcLogPlan(21, { userArgs: '-Xlog:gc*:file=x.log' }).why, 'the JVM arguments already turn on GC logging');
  assert.equal(G.gcLogPlan(21, { userArgs: '-XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 -XX:G1HeapRegionSize=8M' }).why, null, 'a tuned G1 list is not GC logging');
});

test('the memory log goes to its own file in the data folder, secrets hidden', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junction-memlog-'));
  const log = new ErrorLog(dir, { name: 'memory.log', secrets: () => ['supersecretvalue123'] });
  assert.ok(log.write('memory', 'Big pack: not measured: no GC log was written supersecretvalue123'));
  const text = fs.readFileSync(path.join(dir, 'logs', 'memory.log'), 'utf8');
  assert.match(text, /\[memory\] Big pack: not measured: no GC log was written \[hidden\]/);
  assert.ok(!fs.existsSync(path.join(dir, 'logs', 'window-errors.log')));
});

// ---- Dec 2026, "Tensura All The Slime + Tensura: New World": 11 GB, a tuned G1 list (InitiatingHeapOccupancyPercent=15,
// G1MixedGCCountTarget=4, DisableExplicitGC, ...), 28 and 83 minutes, played fine. It said "Recommended 14 GB · it ran short".
// The cause: G1's Concurrent Mark Cycle (15 min of the 83, running next to the game) was counted as pause time, and a high
// pause share alone counted as running short. The fixture is the real log, trimmed around the peak (5967 MB after a mixed collection).

test('real tuned G1 session: concurrent marking is not a pause, and nothing says it ran short', () => {
  const p = G.parseGcLog(log('java21-g1-tuned-tensura.gc.txt'));
  assert.equal(p.peakAfterOldMB, 5967);
  assert.equal(p.pressureCollections, 0, 'no full collection at all');
  assert.equal(p.pauseMs, 874, 'only the Pause lines; the Concurrent Mark Cycle lines add up to minutes');
  const s = G.sessionSummary(p, { minutes: 82.7, xmxMB: 11264, javaMajor: 21, jarMB: 1123 });
  assert.equal(s.short, null);
  assert.ok(s.pauseShare < 0.01);
});

test('real tuned G1 sessions recommend about 8 GB, not 14, also from the sessions saved by the old rule', () => {
  // As saved in instance.json before the fix: the second has thrashing: true from the old pause-share rule.
  const saved = [
    { at: 1797025423796, minutes: 28, xmxMB: 11264, javaMajor: 21, jarMB: 1123, peakMB: 4959, basis: 'old', collections: 886, oldPerMin: 0, pauseShare: 0.102, oom: false, thrashing: false },
    { at: 1797033227304, minutes: 83, xmxMB: 11264, javaMajor: 21, jarMB: 1123, peakMB: 5967, basis: 'old', collections: 3368, oldPerMin: 0, pauseShare: 0.184, oom: false, thrashing: true },
  ];
  const r = R.recommend({ mods: 400, jarMB: 1123, sessions: saved, totalMB: 31909, name: 'Tensura' });
  assert.equal(r.mb, 8 * GB, '5967 MB x 1.3 = 7757 -> 8 GB');
  assert.equal(r.measured.more, false);
  assert.equal(r.reason, 'Recommended 8 GB · used up to 5.83 GB after cleanup, plus room to spare · your PC has 32 GB');
  const fresh = G.sessionSummary(G.parseGcLog(log('java21-g1-tuned-tensura.gc.txt')), { minutes: 82.7, xmxMB: 11264, jarMB: 1123 });
  assert.equal(R.recommend({ mods: 400, jarMB: 1123, sessions: [saved[0], fresh], totalMB: 31909 }).mb, 8 * GB);
});

test('out of memory only when Java really threw it for the heap', () => {
  const yes = [
    'Exception in thread "Render thread" java.lang.OutOfMemoryError: Java heap space',
    '\tCaused by: java.lang.OutOfMemoryError: GC overhead limit exceeded',
    'java.lang.OutOfMemoryError: Java heap space',
    '[21:40:02] [Worker-Main-4/ERROR]: Chunk load failed: java.lang.OutOfMemoryError: Java heap space',
    'Terminating due to java.lang.OutOfMemoryError: Java heap space',
  ];
  for (const l of yes) assert.ok(G.oomKind(l), l);
  assert.equal(G.oomKind(yes[1]), 'GC overhead limit exceeded');
  const no = [
    '[21:25:30] [main/INFO]: [AllTheLeaks] OutOfMemoryError guard installed',
    '[21:25:30] [main/WARN]: Low memory could lead to java.lang.OutOfMemoryError: Java heap space',
    '[21:25:30] [main/INFO]: Registered handler for java.lang.OutOfMemoryError',
    'java.lang.OutOfMemoryError: Metaspace',
    'java.lang.OutOfMemoryError: Direct buffer memory',
    'Mod "memoryleakfix" mentions OutOfMemoryError in its description',
  ];
  for (const l of no) assert.equal(G.oomKind(l), null, l);
});

test('memory.log says what was measured and whether it ran short', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'junction-gcwhy2-'));
  await G.clearGcLog(dir);
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'gclogs', 'java21-g1-tuned-tensura.gc.txt'), path.join(dir, 'logs', 'junction-gc.log'));
  const { why } = await G.finishSession(dir, { minutes: 82.7, xmxMB: 11264, javaMajor: 21 });
  assert.equal(why, 'measured: 82.7 min, up to 5967 MB in use after cleanup of 11264 MB (53 %), 41 collections, paused under 0.1 % of the time; no sign of running short');
  const short = await G.finishSession(dir, { minutes: 82.7, xmxMB: 6656, javaMajor: 21 });
  assert.match(short.why, /; ran short: after cleanup it was still 90 % full$/);
  const oom = await G.finishSession(dir, { minutes: 82.7, xmxMB: 11264, oom: 'Java heap space' });
  assert.match(oom.why, /; ran short: it ran out of memory \(Java heap space\)$/);
});
