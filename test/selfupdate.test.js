'use strict';
// Self-update: the rules around electron-updater, tested with a fake updater that serves a mocked GitHub feed (latest.yml + the installer file).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { UpdateManager, compareVersions, isPrereleasePhase, selfUpdateSupport, plainUpdateError, DAY_MS, FIRST_CHECK_MS } = require('../src/core/updates');

const sha = (buf) => crypto.createHash('sha512').update(buf).digest('base64');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jx-upd-'));

/**
 * Acts like electron-updater against a mocked feed. `feed` is { version, bytes, listedSha512? } or an Error (offline, 404 ...).
 * `selfVerify` makes it do electron-updater's own hash check and fail with its message; with it off, a wrong file reaches Junction's own check.
 */
class FakeUpdater extends EventEmitter {
  constructor(feed, { selfVerify = false } = {}) {
    super();
    this.feed = feed;
    this.selfVerify = selfVerify;
    this.calls = [];
    this.dir = tmp();
  }

  async checkForUpdates() {
    this.calls.push('check');
    if (this.feed instanceof Error) throw this.feed;
    const f = this.feed;
    this.updateInfo = { version: f.version, files: [{ url: `Junction-${f.version}-win-x64.exe`, sha512: f.listedSha512 || sha(f.bytes), size: f.bytes.length }] };
    return { updateInfo: this.updateInfo };
  }

  async downloadUpdate() {
    this.calls.push('download');
    const file = path.join(this.dir, this.updateInfo.files[0].url);
    fs.writeFileSync(file, this.feed.bytes);
    this.emit('download-progress', { percent: 50 });
    if (this.selfVerify && sha(this.feed.bytes) !== this.updateInfo.files[0].sha512) {
      const err = new Error(`sha512 checksum mismatch, expected ${this.updateInfo.files[0].sha512}, got ${sha(this.feed.bytes)}`);
      this.emit('error', err);
      throw err;
    }
    this.emit('update-downloaded', { ...this.updateInfo, downloadedFile: file });
    return [file];
  }

  quitAndInstall(silent, runAfter) {
    this.calls.push(`install:${silent}:${runAfter}`);
    this.onInstall?.();
    if (this.installError) this.emit('error', this.installError);
  }
}

const mk = (feed, o = {}) => {
  const updater = new FakeUpdater(feed, o.updater);
  const m = new UpdateManager({ version: o.version || '0.1.51', updater, support: o.support || { ok: true }, autoCheck: o.autoCheck, recordFile: o.recordFile, timers: o.timers });
  return { m, updater };
};
const installer = Buffer.from('pretend this is the NSIS installer');

test('a newer version is found, downloaded in the background and only then offered; nothing installs until the click', async () => {
  const { m, updater } = mk({ version: '0.1.52', bytes: installer });
  const seen = [];
  m.on('state', (s) => seen.push(s.status));
  const s = await m.check({ manual: true });
  assert.equal(s.status, 'ready');
  assert.equal(s.version, '0.1.52');
  assert.equal(s.notesUrl, 'https://github.com/danielalex011/Junction-Launcher/releases/tag/v0.1.52');
  assert.deepEqual(seen.filter((x, i) => x !== seen[i - 1]), ['checking', 'downloading', 'ready']);
  assert.ok(!updater.calls.some((c) => c.startsWith('install')), 'no install without a click');
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false, 'it is not installed when Junction quits either');
  assert.equal(m.install(), true);
  assert.ok(updater.calls.includes('install:true:true'), 'silent, and Junction opens again');
});

test('the same version, or an older one, is "up to date" and downloads nothing', async () => {
  for (const v of ['0.1.51', '0.1.50']) {
    const { m, updater } = mk({ version: v, bytes: installer });
    const s = await m.check();
    assert.equal(s.status, 'uptodate');
    assert.ok(!updater.calls.includes('download'));
    assert.equal(m.install(), false, 'nothing to install');
  }
});

test('a download that does not match latest.yml is thrown away with a plain message and cannot be installed', async () => {
  // electron-updater's own check fails first: its message becomes a sentence
  const a = mk({ version: '0.1.52', bytes: installer, listedSha512: sha(Buffer.from('something else')) }, { updater: { selfVerify: true } });
  const sa = await a.m.check({ manual: true });
  assert.equal(sa.status, 'error');
  assert.match(sa.message, /did not match its checksum.*installed nothing/);
  assert.ok(!sa.message.includes('expected'), 'the raw hashes are not shown');
  assert.equal(a.m.install(), false);
  // and if the updater let it through, Junction's own check still refuses it and deletes the file
  const b = mk({ version: '0.1.52', bytes: installer, listedSha512: sha(Buffer.from('something else')) });
  const sb = await b.m.check({ manual: true });
  assert.equal(sb.status, 'error');
  assert.match(sb.message, /checksum/);
  assert.equal(b.m.install(), false);
  assert.ok(!b.updater.calls.some((c) => c.startsWith('install')));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!fs.existsSync(path.join(b.updater.dir, 'Junction-0.1.52-win-x64.exe')), 'the bad file is deleted');
});

test('offline: a plain "could not reach GitHub" and the bar stays away; the next check works again', async () => {
  const offline = Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' });
  const { m, updater } = mk(offline);
  const s = await m.check();
  assert.equal(s.status, 'error');
  assert.equal(s.message, 'Could not reach GitHub. Check your internet connection and try again.');
  assert.equal(s.version, null);
  updater.feed = { version: '0.1.52', bytes: installer };
  assert.equal((await m.check()).status, 'ready');
});

test('plain error sentences', () => {
  assert.match(plainUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED')), /Could not reach GitHub/);
  assert.match(plainUpdateError(new Error('HttpError: 403 rate limit exceeded <html>secret body</html>')), /GitHub is busy/);
  assert.match(plainUpdateError(new Error('Cannot find latest.yml in the latest release artifacts (404)')), /No update information/);
  assert.equal(plainUpdateError(new Error('weird <html>body</html>')), 'Could not check for updates. Try again in a little while.');
  assert.ok(!/html|body/.test(plainUpdateError(new Error('weird <html>body</html>'))), 'never shows a response body');
});

test('checks on startup and then once a day, and only when "Check for updates automatically" is on', async () => {
  const fired = [];
  const timers = {
    setTimeout: (fn, ms) => { fired.push(['timeout', ms, fn]); return fired.length; },
    setInterval: (fn, ms) => { fired.push(['interval', ms, fn]); return fired.length; },
    clearTimeout() {}, clearInterval() {},
  };
  let on = true;
  const { m, updater } = mk({ version: '0.1.51', bytes: installer }, { timers, autoCheck: () => on });
  m.start();
  assert.deepEqual(fired.map((f) => [f[0], f[1]]), [['timeout', FIRST_CHECK_MS], ['interval', DAY_MS]]);
  assert.equal(DAY_MS, 24 * 60 * 60 * 1000);
  fired[0][2]();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(updater.calls.filter((c) => c === 'check').length, 1);
  on = false;
  fired[1][2]();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(updater.calls.filter((c) => c === 'check').length, 1, 'switched off: the daily check does nothing');
  assert.equal((await m.check({ manual: true })).status, 'uptodate', 'but Check now always works');
});

test('only the installed NSIS build updates itself; dev builds, the zip and the MSI point to the Releases page', async () => {
  const base = { platform: 'win32', packaged: true, devBuild: false, exePath: 'C:\\Users\\x\\AppData\\Local\\Programs\\Junction\\Junction.exe', productName: 'Junction' };
  assert.deepEqual(selfUpdateSupport({ ...base, exists: (f) => /Uninstall Junction\.exe$/.test(f) }), { ok: true, reason: '' });
  assert.equal(selfUpdateSupport({ ...base, exists: () => false }).reason, 'portable', 'zip / MSI: no NSIS uninstaller next to the exe');
  assert.equal(selfUpdateSupport({ ...base, devBuild: true, exists: () => true }).reason, 'dev');
  assert.equal(selfUpdateSupport({ ...base, packaged: false, exists: () => true }).reason, 'dev');
  assert.equal(selfUpdateSupport({ ...base, platform: 'linux', exists: () => true }).ok, false);
  const { m, updater } = mk({ version: '0.1.99', bytes: installer }, { support: { ok: false, reason: 'portable' } });
  m.start();
  const s = await m.check({ manual: true });
  assert.equal(s.status, 'unsupported');
  assert.equal(s.supported, false);
  assert.equal(s.releasesUrl, 'https://github.com/danielalex011/Junction-Launcher/releases');
  assert.deepEqual(updater.calls, [], 'no request at all');
  assert.equal(m.install(), false);
});

test('pre-releases count while Junction itself is a pre-release (0.x or tagged)', () => {
  assert.equal(isPrereleasePhase('0.1.51'), true);
  assert.equal(isPrereleasePhase('0.2.0'), true);
  assert.equal(isPrereleasePhase('1.0.0-beta.2'), true);
  assert.equal(isPrereleasePhase('1.0.0'), false);
  const { updater } = mk({ version: '0.2.0', bytes: installer });
  assert.equal(updater.allowPrerelease, true);
  const stable = new UpdateManager({ version: '1.2.0', updater: new FakeUpdater({ version: '1.3.0', bytes: installer }), support: { ok: true } });
  assert.equal(stable.updater.allowPrerelease, false);
  assert.equal(updater.allowDowngrade, false);
});

test('version order: patches, minors, pre-releases', () => {
  assert.equal(compareVersions('0.1.52', '0.1.51'), 1);
  assert.equal(compareVersions('0.2.0', '0.1.99'), 1);
  assert.equal(compareVersions('0.1.51', '0.1.51'), 0);
  assert.equal(compareVersions('0.2.0-beta.1', '0.2.0'), -1);
  assert.equal(compareVersions('0.2.0-beta.2', '0.2.0-beta.10'), -1);
  assert.equal(compareVersions('v0.2.0', '0.1.9'), 1);
  assert.equal(compareVersions('nonsense', '0.1.0'), null);
});

test('wiring: the installer is built with a GitHub feed and latest.yml, main.js never auto-installs, and the page has the bar and the settings', () => {
  const root = path.join(__dirname, '..');
  const rd = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
  const pkg = JSON.parse(rd('package.json'));
  assert.deepEqual(pkg.build.publish, [{ provider: 'github', owner: 'danielalex011', repo: 'Junction-Launcher' }]);
  assert.match(pkg.scripts['dist:win'], /--publish never/, 'building never uploads anything');
  assert.ok(pkg.dependencies['electron-updater'], 'electron-updater ships inside the app');
  const main = rd('src', 'main', 'main.js');
  assert.equal(pkg.build.nsis.oneClick, false, 'the first install still shows the full installer');
  assert.equal(pkg.build.nsis.allowToChangeInstallationDirectory, true, 'with the folder choice');
  assert.match(main, /handle\('updates:install', async \(\) => \{\s*if \(running\.size\) throw new Error\('Close Minecraft first/, 'blocked while a game runs');
  assert.match(main, /require\('electron-updater'\)/);
  assert.ok(!/autoInstallOnAppQuit\s*=\s*true/.test(main));
  for (const c of ['updates:state', 'updates:check', 'updates:install', 'updates:dismiss']) assert.ok(main.includes(`handle('${c}'`), c);
  assert.match(rd('src', 'main', 'preload.js'), /'updates:state'/);
  assert.match(rd('src', 'renderer', 'index.html'), /<script src="selfupdate\.js">/);
  const ui = rd('src', 'renderer', 'selfupdate.js');
  for (const w of ['Install and restart', 'Release notes', 'New versions are on the Releases page']) assert.ok(ui.includes(w) || rd('src', 'renderer', 'settings.js').includes(w), w);
  assert.match(ui, /Check for updates automatically/);
  assert.match(ui, /Check now/);
  assert.match(rd('src', 'renderer', 'settings.js'), /selfUpdateSection\(s, info, auto\)/, 'in the About tab');
  assert.match(rd('src', 'renderer', 'settings.js'), /GitHub \(to look for a new version of Junction/, 'the Privacy text says so');
  assert.match(rd('src', 'core', 'settings.js'), /checkForUpdates: true/);
  assert.match(rd('README.md'), /latest\.yml/);
  assert.match(rd('README.md'), /Junction-\d+\.\d+\.\d+-win-x64\.exe\.blockmap|\.exe\.blockmap/);
});

test('the installed electron-updater: quitAndInstall(true, true) runs the installer silently and opens Junction again', () => {
  const { NsisUpdater } = require('electron-updater/out/NsisUpdater');
  const u = Object.create(NsisUpdater.prototype); // without the constructor, which needs a running Electron app
  Object.assign(u, { _logger: { info() {}, warn() {}, error() {} }, quitAndInstallCalled: false, autoRunAppAfterInstall: true });
  const started = [];
  u.spawnLog = async (file, args) => { started.push([file, args]); return true; }; // nothing is really started
  Object.defineProperty(u, 'downloadedUpdateHelper', { value: { file: 'C:\\tmp\\new.exe', packageFile: null, downloadedFileInfo: { isAdminRightsRequired: false } } });
  const real = u.install;
  u.install = (...a) => { real.apply(u, a); return false; }; // false: it doesn't go on to quit the app
  u.quitAndInstall(true, true);
  assert.deepEqual(started, [['C:\\tmp\\new.exe', ['--updated', '/S', '--force-run']]], 'no /D=: the installer keeps the folder it has on record');
});

test('the version being installed is written down before Junction closes, and the next start says how it went', async () => {
  const recordFile = path.join(tmp(), 'update-install.json');
  const { m, updater } = mk({ version: '0.1.52', bytes: installer }, { recordFile });
  assert.equal(m.state.lastInstall, null);
  await m.check();
  assert.ok(!fs.existsSync(recordFile), 'downloading alone writes nothing');
  let seen = null;
  updater.onInstall = () => { seen = JSON.parse(fs.readFileSync(recordFile, 'utf8')); };
  m.install();
  assert.equal(seen.version, '0.1.52');
  assert.equal(seen.from, '0.1.51');

  // The old version is still here: said on every start until it is closed, and never installs or retries by itself.
  for (let i = 0; i < 2; i++) {
    const old = mk({ version: '0.1.52', bytes: installer }, { recordFile });
    assert.deepEqual([old.m.state.lastInstall.result, old.m.state.lastInstall.version], ['failed', '0.1.52']);
    assert.deepEqual(old.updater.calls, []);
  }
  // Try again: downloads, then waits for the click.
  const again = mk({ version: '0.1.52', bytes: installer }, { recordFile });
  assert.equal((await again.m.check({ manual: true })).status, 'ready');
  assert.ok(!again.updater.calls.some((c) => c.startsWith('install')));

  // The new version runs: said once.
  const done = mk({ version: '0.1.52', bytes: installer }, { recordFile, version: '0.1.52' });
  assert.deepEqual(done.m.state.lastInstall, { result: 'updated', version: '0.1.52', notesUrl: 'https://github.com/danielalex011/Junction-Launcher/releases/tag/v0.1.52' });
  assert.ok(!fs.existsSync(recordFile));
  assert.equal(mk({ version: '0.1.52', bytes: installer }, { recordFile, version: '0.1.52' }).m.state.lastInstall, null);
});

test('install record: closing the message forgets it, a damaged file is ignored, and a newer version by hand counts as updated', () => {
  const recordFile = path.join(tmp(), 'update-install.json');
  const write = (v) => fs.writeFileSync(recordFile, v);
  write(JSON.stringify({ version: '0.1.52' }));
  const { m } = mk({ version: '0.1.52', bytes: installer }, { recordFile });
  m.dismissLastInstall();
  assert.equal(m.state.lastInstall, null);
  assert.ok(!fs.existsSync(recordFile));
  for (const bad of ['{ half', 'null', '{"version":"<b>x</b>"}']) {
    write(bad);
    assert.equal(mk({ version: '0.1.52', bytes: installer }, { recordFile }).m.state.lastInstall, null, bad);
  }
  write(JSON.stringify({ version: '0.1.52' }));
  const s = mk({ version: '0.1.53', bytes: installer }, { recordFile, version: '0.1.53' }).m.state;
  assert.deepEqual([s.lastInstall.result, s.lastInstall.version], ['updated', '0.1.53']);
});

test('an installer that cannot be started: a plain error, Junction stays open, and the click works again', async () => {
  const recordFile = path.join(tmp(), 'update-install.json');
  const { m, updater } = mk({ version: '0.1.52', bytes: installer }, { recordFile });
  await m.check();
  updater.installError = new Error('spawn EPERM C:\\secret');
  assert.throws(() => m.install(), (e) => /could not be started.*Releases page/.test(e.message) && !/EPERM/.test(e.message));
  assert.ok(!fs.existsSync(recordFile), 'nothing to report at the next start');
  updater.installError = null;
  assert.equal(m.install(), true);
});

test('the bar and the messages: what is said before closing, after a failed install and after a good one', async () => {
  const { openPage } = require('./fakedom');
  const base = { supported: true, status: 'idle', current: '0.1.51', version: null, percent: 0, message: '', releasesUrl: 'https://x/releases', lastInstall: null };
  const open = async (state, { install } = {}) => {
    const asked = [];
    const page = openPage(['helpers.js', 'dialogs.js'], { call: async (channel, ...a) => {
      asked.push([channel, ...a]);
      if (channel === 'updates:state') return state;
      if (channel === 'updates:install' && install) return install();
      return null;
    } });
    const bar = page.document.createElement('div');
    bar.setAttribute('id', 'update-bar');
    page.document.append(bar);
    page.document.getElementById = (id) => page.document.querySelector(`#${id}`);
    page.run(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'selfupdate.js'), 'utf8'));
    await page.settle();
    return { page, bar, asked, toasts: () => page.document.querySelector('#toasts').textContent };
  };

  const ready = await open({ ...base, status: 'ready', version: '0.1.52' }, { install: () => { throw new Error('Close Minecraft first, then install the update.'); } });
  assert.match(ready.bar.textContent, /Junction will close for a moment and open again by itself\./);
  const btn = ready.page.button('Install and restart');
  // In a browser currentTarget is gone once the handler has waited.
  const ev = { currentTarget: btn };
  const click = btn.listeners.click[0](ev);
  ev.currentTarget = null;
  await click;
  assert.match(ready.toasts(), /Close Minecraft first/);
  assert.equal(btn.disabled, false, 'can be clicked again after closing the game');

  const failed = await open({ ...base, lastInstall: { result: 'failed', version: '0.1.52' } });
  assert.match(failed.bar.textContent, /The update to 0\.1\.52 didn't finish.*You still have 0\.1\.51/);
  await failed.page.button('Open the Releases page').click();
  await failed.page.button('Try again').click();
  await failed.page.all('button').find((b) => b.getAttribute('aria-label') === 'Close this message').click();
  assert.deepEqual(failed.asked.slice(1), [['shell:open', 'https://x/releases'], ['updates:check'], ['updates:dismiss']], 'Try again never installs by itself');
  failed.page.emit('updates:state', { ...base, status: 'error', manual: true, message: 'Could not reach GitHub.', lastInstall: { result: 'failed', version: '0.1.52' } });
  assert.match(failed.bar.textContent, /Could not reach GitHub/);
  failed.page.emit('updates:state', { ...base });
  assert.equal(failed.bar.hidden, true);

  const updated = { ...base, current: '0.1.52', lastInstall: { result: 'updated', version: '0.1.52', notesUrl: 'https://x/v0.1.52' } };
  const good = await open(updated);
  good.page.emit('updates:state', updated);
  assert.equal(good.toasts().match(/Updated to 0\.1\.52/g).length, 1, 'said once');
  assert.equal(good.bar.hidden, true);
  assert.ok(good.asked.some((a) => a[0] === 'updates:dismiss'));
  await good.page.button("What's new").click();
  assert.deepEqual(good.asked.at(-1), ['shell:open', 'https://x/v0.1.52']);
});
