'use strict';
// Which Junction this is: the release, or the dev build made by npm run deploy:dev (a packaged folder with dev-build.txt next to the exe).
// The dev build gets its own name, Windows app ID, Electron profile folder and single-instance lock, but it keeps using the release's
// data folder (%APPDATA%\Junction\data) and its encryption key, so it works on the same instances, accounts and settings.
// Plain Node: never requires Electron.
const fs = require('fs');
const path = require('path');

const RELEASE = Object.freeze({ dev: false, name: 'Junction', appUserModelId: 'dk.junction.launcher', icon: 'icon.png' });
const DEV = Object.freeze({ dev: true, name: 'Junction Dev', appUserModelId: 'dk.junction.launcher.dev', icon: 'icon-dev.png' });

/** npm start stays the release identity (it runs from the repo, and the README screenshots come from it); only a deploy:dev folder is Junction Dev. */
function identityFor({ packaged, exePath, exists = fs.existsSync }) {
  if (!packaged || !exePath) return RELEASE;
  try { return exists(path.join(path.dirname(exePath), 'dev-build.txt')) ? DEV : RELEASE; } catch { return RELEASE; }
}

const displayVersion = (version, id) => (id.dev ? `${version}-dev` : String(version));

/**
 * Chromium encrypts secrets (safeStorage) with a key kept in "Local State" in the Electron profile folder. The dev build has its own
 * profile folder, so it takes the release's key before the app is ready; otherwise it couldn't read the accounts and keys the release saved.
 * If only the dev build has a key so far, the release gets that one, so whatever the dev build saves stays readable there too.
 * Returns what it did: 'adopted' | 'seeded' | 'same' | 'none'.
 */
function shareCryptoKey(releaseDir, devDir) {
  const read = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'Local State'), 'utf8')); } catch { return null; } };
  const write = (dir, json) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify(json)); };
  const rel = read(releaseDir);
  const dev = read(devDir);
  const relKey = rel?.os_crypt?.encrypted_key;
  const devKey = dev?.os_crypt?.encrypted_key;
  if (relKey) {
    if (devKey === relKey) return 'same';
    write(devDir, { ...(dev || {}), os_crypt: { ...rel.os_crypt } });
    return 'adopted';
  }
  if (devKey && !fs.existsSync(path.join(releaseDir, 'Local State'))) {
    write(releaseDir, { os_crypt: { ...dev.os_crypt } });
    return 'seeded';
  }
  return 'none';
}

/**
 * Is a Junction using this Electron profile folder open right now? Chromium keeps a "lockfile" there, opened without sharing, while
 * it runs and deletes it on exit. Only used to spot an older release (from before the data-folder lock) while the dev build starts.
 */
function profileInUse(dir) {
  const f = path.join(dir, 'lockfile');
  if (!fs.existsSync(f)) return false;
  try { fs.closeSync(fs.openSync(f, 'r+')); return false; } catch (e) { return ['EBUSY', 'EPERM', 'EACCES'].includes(e.code); }
}

module.exports = { RELEASE, DEV, identityFor, displayVersion, shareCryptoKey, profileInUse };
