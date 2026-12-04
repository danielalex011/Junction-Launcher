'use strict';
// Junction Dev (npm run deploy:dev) next to the installed release: own name, app ID, profile and icon; same data folder, never both open.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { RELEASE, DEV, identityFor, displayVersion, shareCryptoKey, profileInUse } = require('../src/core/identity');
const { lockName, acquireDataLock, alreadyOpenMessage } = require('../src/core/datalock');
const { tmpDir } = require('./helpers');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('only a packaged folder with dev-build.txt is Junction Dev; npm start and dist:win builds stay Junction', () => {
  const exePath = 'C:\\Users\\x\\Documents\\Junction-Launcher developer\\Junction Dev.exe';
  assert.equal(identityFor({ packaged: true, exePath, exists: (f) => f.endsWith('dev-build.txt') }), DEV);
  assert.equal(identityFor({ packaged: true, exePath, exists: () => false }), RELEASE);
  assert.equal(identityFor({ packaged: false, exePath, exists: () => true }), RELEASE, 'npm start');
  assert.equal(RELEASE.name, 'Junction');
  assert.equal(RELEASE.appUserModelId, pkg.build.appId, 'the release keeps the installer\'s app ID');
  assert.notEqual(DEV.appUserModelId, RELEASE.appUserModelId);
  assert.equal(displayVersion('0.2.5', DEV), '0.2.5-dev');
  assert.equal(displayVersion('0.2.5', RELEASE), '0.2.5');
  assert.ok(fs.existsSync(path.join(root, 'src', 'renderer', DEV.icon)) && fs.existsSync(path.join(root, 'build', 'icon-dev.png')));
});

test('the dev build takes the release\'s encryption key, so it can read the accounts and keys the release saved', () => {
  const rel = tmpDir(); const dev = tmpDir();
  fs.writeFileSync(path.join(rel, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'REL' }, other: 1 }));
  fs.writeFileSync(path.join(dev, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'DEV' }, keep: true }));
  assert.equal(shareCryptoKey(rel, dev), 'adopted');
  const out = JSON.parse(fs.readFileSync(path.join(dev, 'Local State'), 'utf8'));
  assert.deepEqual(out, { os_crypt: { encrypted_key: 'REL' }, keep: true }, 'only the key is taken over');
  assert.equal(shareCryptoKey(rel, dev), 'same');
  // only the dev build has run so far: the release starts with the dev build's key
  const rel2 = tmpDir();
  assert.equal(shareCryptoKey(rel2, dev), 'seeded');
  assert.equal(JSON.parse(fs.readFileSync(path.join(rel2, 'Local State'), 'utf8')).os_crypt.encrypted_key, 'REL');
  assert.equal(shareCryptoKey(tmpDir(), tmpDir()), 'none');
  assert.equal(profileInUse(tmpDir()), false);
});

test('one Junction per data folder: the second one learns who has it open, and can start once it closes', async () => {
  const data = tmpDir();
  const first = await acquireDataLock(data, { name: 'Junction' });
  assert.equal(first.ok, true);
  const second = await acquireDataLock(data, { name: 'Junction Dev' });
  assert.equal(second.ok, false);
  assert.equal(second.holder.name, 'Junction');
  assert.equal(alreadyOpenMessage(second.holder), 'Junction is already open. Close it first.');
  assert.equal(alreadyOpenMessage(null), 'Junction is already open. Close it first.');
  const other = await acquireDataLock(tmpDir(), { name: 'Junction Dev' });
  assert.equal(other.ok, true, 'another data folder is not blocked');
  await other.release();
  await first.release();
  const third = await acquireDataLock(data, { name: 'Junction Dev' });
  assert.equal(third.ok, true);
  await third.release();
  if (process.platform === 'win32') assert.equal(lockName('C:\\Users\\X\\Data', 'win32'), lockName('c:\\users\\x\\data', 'win32'), 'Windows paths ignore case');
});

test('release builds are unchanged: name, app ID, icon, output folder and updater feed', () => {
  assert.equal(pkg.productName, 'Junction');
  assert.equal(pkg.build.productName, 'Junction');
  assert.equal(pkg.build.appId, 'dk.junction.launcher');
  assert.equal(pkg.build.win.icon, 'build/icon.png');
  assert.equal(pkg.build.directories.output, 'dist');
  assert.deepEqual(pkg.build.publish, [{ provider: 'github', owner: 'danielalex011', repo: 'Junction-Launcher' }]);
  assert.equal(pkg.scripts['dist:win'], 'electron-builder --win --publish never');
  const main = read('src', 'main', 'main.js');
  assert.match(main, /app\.setAppUserModelId\(IDENTITY\.appUserModelId\)/);
  assert.match(main, /DEV_DATA \|\| path\.join\(app\.getPath\('userData'\), 'data'\)/, 'the release keeps its data folder');
  assert.match(main, /devBuild: isDevBuild\(\), exePath/, 'dev builds still never load electron-updater');
  assert.ok(main.indexOf('acquireDataLock(dataRoot()') < main.indexOf('createContext(dataRoot()'), 'the lock comes before anything touches the data');
});

test('deploy:dev builds Junction Dev with --config overrides into dist/dev, never through package.json', () => {
  const { BUILDER_ARGS, DEV_NAME, EXE } = require('../tools/deploy-dev');
  assert.equal(DEV_NAME, DEV.name);
  assert.equal(EXE, 'Junction Dev.exe');
  assert.ok(BUILDER_ARGS.includes('--config.productName=Junction Dev'));
  assert.ok(BUILDER_ARGS.includes('--config.win.icon=build/icon-dev.png'));
  assert.ok(BUILDER_ARGS.includes('--config.directories.output=dist/dev'), 'dist/win-unpacked (what dist:win zips) never holds a dev build');
  assert.ok(!BUILDER_ARGS.some((a) => /extraMetadata|appId/.test(a)));
});
