'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Menu, protocol, net, nativeImage, clipboard, Notification, nativeTheme } = require('electron');
const os = require('os');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const fs = require('fs');
const path = require('path');
const { marked } = require('marked');

const { createContext } = require('../core/context');
const { Accounts } = require('../core/auth/accounts');
const { Instances, isLinkedPack } = require('../core/instances');
const { InstanceIcons, packIconOf } = require('../core/instanceicons');
const { createSources, searchAll, categoriesFor, compatibleLoaders } = require('../core/sources');
const { News } = require('../core/news');
const { DEFAULT_APPEARANCE, BG_FILE, windowBackground, normalizeAppearance } = require('../core/appearance');
const Themes = require('../renderer/themes');
const { Home } = require('../core/home');
const { composeHead, steveHead } = require('../core/skin');
const { Skins } = require('../core/skins');
const { Screenshots } = require('../core/screenshots');
const { compareSources } = require('../core/sources/choose');
const { descriptionHtml, projectInfo, galleryOf, projectExtras } = require('../core/sources/projectpage');
const { ErrorLog, scrub } = require('../core/errorlog');
const { ContentManager } = require('../core/content/manager');
const { Modpacks } = require('../core/content/modpacks');
const { PackLink } = require('../core/content/packlink');
const { SecondPack } = require('../core/content/secondpack');
const { DepFix } = require('../core/content/depfix');
const { describeUnknown, hasFindings } = require('../core/content/vetting');
const { BlockedWatcher } = require('../core/content/blocked');
const { exportMrpack, exportCurseForge, exportableEntries } = require('../core/content/export');
const { detectInstance, importInstance, scanLaunchers } = require('../core/content/importer');
const { listGameVersions } = require('../core/minecraft/versions');
const { listLoaderVersions, pickDefault, LOADER_NAMES } = require('../core/loaders');
const { prepareInstance, launch } = require('../core/minecraft/launch');
const gclog = require('../core/gclog');
const { javaMajorFor } = require('../core/minecraft/java');
const { createHintDetector, attachFiles } = require('../core/minecraft/crashhints');
const crashfiles = require('../core/minecraft/crashfiles');
const modchanges = require('../core/minecraft/modchanges');
const culprit = require('../core/minecraft/culprit');
const { readJar } = require('../core/content/modreqs');
const { shortId, sniffImage, safeJoin } = require('../core/util');
const { loadBuildConfig } = require('../core/build-config');
const { HttpError, describeError } = require('../core/http');
const { findJavas, testJava } = require('../core/javafinder');
const { runtimeRows, downloadRuntime, removeRuntime, majorForInstance } = require('../core/minecraft/javainfo');
const memrec = require('../core/memrec');
const { cacheInfo, clearCache } = require('../core/storage');
const { diskSpace, checkSpace, MIN_FREE_BYTES, MIN_FREE_PERCENT } = require('../core/space');
const { inspectSource, planCopy, copyFrom, compareWorld } = require('../core/content/worldcopy');
const { listWorlds, worldDetails, worldDirOf, setDataPack, backupWorld, lookupModNames, withModrinth, installPlan } = require('../core/worlds');
const { Templates } = require('../core/content/templates');
const { buildDebugInfo } = require('../core/debuginfo');
const { readLicenses } = require('../core/licenses');
const { notificationFor } = require('../core/notify');

const VERSION = require('../../package.json').version;
const { UpdateManager, selfUpdateSupport, INSTALL_RECORD } = require('../core/updates');
const { identityFor, displayVersion, shareCryptoKey, profileInUse } = require('../core/identity');
const { acquireDataLock, alreadyOpenMessage } = require('../core/datalock');

// Release or dev build (npm run deploy:dev). The dev build is "Junction Dev": its own name, Windows app ID and Electron profile
// folder (%APPDATA%\Junction Dev, which also gives it its own single-instance lock), but the release's data folder and encryption key.
const IDENTITY = identityFor({ packaged: app.isPackaged, exePath: app.getPath('exe') });
const RELEASE_PROFILE = path.join(app.getPath('appData'), 'Junction');
const DEV_DATA = IDENTITY.dev && !app.commandLine.hasSwitch('user-data-dir') ? path.join(RELEASE_PROFILE, 'data') : null;
if (DEV_DATA) {
  app.setName(IDENTITY.name);
  app.setPath('userData', path.join(app.getPath('appData'), IDENTITY.name));
  try { shareCryptoKey(RELEASE_PROFILE, app.getPath('userData')); } catch (e) { console.error(`Could not share the encryption key with the release: ${e.message}`); }
}
const APP_ICON = path.join(__dirname, '..', 'renderer', IDENTITY.icon);
let win = null;
const bgDir = () => path.join(ctx.root, 'appearance'); // the chosen background picture (copied here)
let ctx; let accounts; let skins; let instances; let sources; let content; let templates; let modpacks; let home; let news; let packlink; let secondpack; let depfix; let errorLog; let memLog; let instIcons; let screenshots;
const running = new Map();
const lastHints = new Map(); // instance id -> plain-words reasons the last run failed (kept after the game closes, until the next launch)
const blockedSessions = new Map();
let pendingOpenFiles = [];

// Instance pictures stored on disk are shown through junction-icon://<instance-id>/, and the Screenshots page's pictures through
// junction-icon://screenshots/<instance-id>/<thumb|full>/<file name> (the same scheme, so the page's CSP stays as it is).
protocol.registerSchemesAsPrivileged([
  { scheme: 'junction-icon', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'junction-bg', privileges: { standard: true, secure: true, supportFetchAPI: true } }, // the chosen background picture: junction-bg://bg/?v=<n>
  { scheme: 'junction-skin', privileges: { standard: true, secure: true, supportFetchAPI: true } }, // account heads: junction-skin://<account-id>/
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

function dataRoot() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) return path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'JunctionData');
  const exeDir = path.dirname(app.getPath('exe'));
  if (fs.existsSync(path.join(exeDir, 'portable.txt'))) return path.join(exeDir, 'JunctionData');
  if (process.env.JUNCTION_DATA) return process.env.JUNCTION_DATA;
  return DEV_DATA || path.join(app.getPath('userData'), 'data');
}

let encryptionAvailable = false;
const osCrypto = {
  async encrypt(s) {
    if (encryptionAvailable) return `enc:${(await safeStorage.encryptStringAsync(String(s))).toString('base64')}`;
    return `b64:${Buffer.from(String(s), 'utf8').toString('base64')}`;
  },
  async decrypt(s) {
    s = String(s || '');
    if (s.startsWith('enc:')) return (await safeStorage.decryptStringAsync(Buffer.from(s.slice(4), 'base64'))).result;
    return Buffer.from(s.replace(/^b64:/, ''), 'base64').toString('utf8');
  },
};

/** The cropped face + hat of an account's cached skin as a PNG (made on first use, then kept next to the skin). */
function accountHead(id) {
  try {
    if (accounts.get(id)?.type === 'offline') return nativeImage.createFromBitmap(steveHead(8), { width: 64, height: 64 }).toPNG(); // no skin: the default face
    const head = accounts.headFile(id);
    const raw = accounts.skinFile(id);
    if (!fs.existsSync(raw)) return null;
    if (fs.existsSync(head) && fs.statSync(head).mtimeMs >= fs.statSync(raw).mtimeMs) return fs.readFileSync(head);
    const img = nativeImage.createFromBuffer(fs.readFileSync(raw));
    const { width, height } = img.getSize();
    const bmp = composeHead(img.toBitmap(), width, height, 8);
    const png = nativeImage.createFromBitmap(bmp, { width: 64, height: 64 }).toPNG();
    fs.writeFileSync(head, png);
    return png;
  } catch { return null; }
}

const SHOT_THUMB_WIDTH = 480; // sharp on the widest card at 125% size
/** What the Screenshots page needs from Electron. Every path comes from core/screenshots.js, which has checked it. */
const shotTools = {
  shrink(buf) {
    let img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return null;
    if (img.getSize().width > SHOT_THUMB_WIDTH) img = img.resize({ width: SHOT_THUMB_WIDTH, quality: 'good' });
    return img.toJPEG(82);
  },
  copy(file) {
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) throw new Error("That picture couldn't be read, so it wasn't copied. Use Show in folder and open it there to check it.");
    clipboard.writeImage(img);
  },
  reveal: (file) => shell.showItemInFolder(file),
  trash: (file) => shell.trashItem(file),
};

/** Answers junction-icon://screenshots/<instance-id>/<thumb|full>/<file name>. */
async function screenshotResponse(pathname) {
  const notFound = () => new Response('not found', { status: 404 });
  try {
    const m = /^\/([a-z0-9-]+)\/(thumb|full)\/([^/]+)$/.exec(pathname);
    if (!m) return notFound();
    const name = decodeURIComponent(m[3]);
    if (m[2] === 'thumb') {
      const jpg = await screenshots.thumbnail(m[1], name);
      return jpg ? new Response(jpg, { headers: { 'content-type': 'image/jpeg' } }) : notFound();
    }
    const { file, mime } = await screenshots.picture(m[1], name);
    return new Response(await fs.promises.readFile(file), { headers: { 'content-type': mime } });
  } catch { return notFound(); } // gone, damaged or refused: the page shows "Picture not available"
}

/** Refreshes an account's cached head in the background and tells the window when it changed. */
function refreshHead(id) {
  accounts.refreshHead(id).then((changed) => { if (changed) send('accounts:changed'); }).catch(() => {});
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      console.error(`[${channel}]`, scrub(err?.stack || err, ctx?.settings?.secretValues() || [])); // never the raw error: it can carry a response body or URL with the app ID
      // Download-server errors can carry whole HTML pages: show a plain sentence instead.
      return { ok: false, error: err instanceof HttpError ? describeError(err) : String(err?.message || err), code: err?.code };
    }
  });
}

function isHttpUrl(u) {
  try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; }
}

function startBlockedSession(instId, items) {
  if (!items?.length) return null;
  const sessionId = shortId(8);
  const w = new BlockedWatcher(content, instId, items, app.getPath('downloads'));
  w.on('update', (status) => send('blocked:update', { sessionId, status }));
  w.on('complete', () => send('blocked:complete', { sessionId, instanceId: instId })); // kept until the window closes: it may ask for the status after this
  blockedSessions.set(sessionId, w);
  w.start();
  return { sessionId, status: w.status(), downloadsDir: app.getPath('downloads') };
}

function registerIpc() {
  handle('app:info', async () => ({
    version: VERSION,
    dataDir: ctx.root,
    platform: process.platform,
    cfConfigured: sources.curseforge.configured(),
    msConfigured: Boolean(ctx.settings.get('msClientId')),
    encryption: encryptionAvailable,
    loaderNames: LOADER_NAMES,
    totalMemMB: Math.floor(os.totalmem() / 1024 / 1024),
    canTranslucent: canTranslucent(),
    devBuild: isDevBuild(), // dev builds (npm start, deploy:dev) show the Advanced sign-in and CurseForge fields
    appName: IDENTITY.name, // "Junction Dev" in a deploy:dev folder
    devIdentity: IDENTITY.dev,
    displayVersion: displayVersion(VERSION, IDENTITY), // 0.2.5-dev there
  }));
  handle('updates:state', async () => selfUpdates.state);
  handle('updates:check', async () => selfUpdates.check({ manual: true }));
  handle('updates:install', async () => {
    if (running.size) throw new Error('Close Minecraft first, then install the update.');
    return selfUpdates.install();
  });
  handle('updates:dismiss', async () => selfUpdates.dismissLastInstall());
  handle('settings:get', async () => ctx.settings.publicView());
  handle('settings:set', async (patch) => ctx.settings.update(patch));
  handle('tasks:list', async () => ({ active: ctx.tasks.list(), history: ctx.tasks.getHistory() }));
  handle('tasks:pause', async (id) => ctx.tasks.pause(String(id)));
  handle('tasks:resume', async (id) => ctx.tasks.resume(String(id)));
  handle('tasks:cancel', async (id) => ctx.tasks.cancel(String(id)));
  handle('tasks:removeHistory', async (id) => ctx.tasks.removeHistory(String(id)));
  handle('tasks:clearHistory', async () => ctx.tasks.clearHistory());

  // --- versions & loaders
  handle('mc:versions', async (opts) => listGameVersions(ctx, opts || {}));
  handle('loader:versions', async (loader, mc) => {
    const list = await listLoaderVersions(ctx, loader, mc);
    return { list, default: pickDefault(list)?.version || null };
  });

  // --- instances
  const withState = (i) => ({
    ...i,
    running: running.has(i.id),
    state: running.get(i.id)?.state || null,
    linked: isLinkedPack(i),
    iconSrc: typeof i.icon === 'string' && i.icon.startsWith('local:') ? `junction-icon://${i.id}/?v=${i.iconVersion || 0}` : (i.icon || null),
    packIcon: packIconOf(i),
  });
  handle('inst:list', async () => (await instances.list()).map(withState));
  handle('inst:get', async (id) => withState(await instances.get(id)));
  handle('inst:pickIcon', async (id) => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a picture for this instance', properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }] });
    if (r.canceled) return null;
    return withState(await instances.setIconFromFile(id, r.filePaths[0]));
  });
  handle('inst:setIcon', async (id, filePath) => withState(await instances.setIconFromFile(id, filePath)));
  handle('inst:clearIcon', async (id) => withState(await instances.clearIcon(id)));
  // The icon editor: symbols + colours, your own picture (cropped in the editor, checked here), the letter, the pack's picture.
  const iconChanged = (inst) => { const v = withState(inst); send('inst:iconChanged', { id: v.id, icon: v.icon, iconSrc: v.iconSrc, iconVersion: v.iconVersion }); return v; };
  handle('icon:catalog', async () => instIcons.catalog());
  handle('icon:recents', async () => instIcons.recents());
  handle('icon:pickImage', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a picture for this instance', properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }] });
    return r.canceled || !r.filePaths[0] ? null : instIcons.readImage(r.filePaths[0]);
  });
  handle('icon:readImage', async (filePath) => instIcons.readImage(String(filePath)));
  handle('icon:setSymbol', async (id, style) => iconChanged(await instIcons.setSymbol(id, style)));
  handle('icon:setImage', async (id, dataUrl) => iconChanged(await instIcons.setImage(id, dataUrl)));
  handle('icon:useRecent', async (id, file) => iconChanged(await instIcons.useRecentImage(id, file)));
  handle('icon:setLetter', async (id) => iconChanged(await instIcons.setLetter(id)));
  handle('icon:resetPack', async (id) => iconChanged(await instIcons.resetToPack(id)));
  handle('inst:create', async (opts) => instIcons.create(opts)); // with the New instance window's picture (iconChoice), else a random symbol
  handle('inst:update', async (id, patch) => {
    const cur = await instances.get(id);
    if (isLinkedPack(cur) && ((patch.mcVersion && patch.mcVersion !== cur.mcVersion) || (patch.loader && JSON.stringify(patch.loader) !== JSON.stringify(cur.loader)))) {
      throw new Error(`${cur.pack.name} sets the Minecraft version and loader. Unlink the modpack in Settings to change them.`);
    }
    // The second pack is linked and unlinked through its own handlers (they keep content.json and its record in step).
    const { pack2: _p2, unlinkedPack2: _u2, ...rest } = patch || {};
    return instances.update(id, rest);
  });
  handle('inst:delete', async (id) => {
    if (running.has(id)) throw new Error('Stop the game before deleting this instance.');
    await instances.remove(id);
    await depfix.dropCaches(id);
  });
  handle('group:save', async (g) => instances.saveGroup({ name: g?.name, from: g?.from || null, ids: Array.isArray(g?.ids) ? g.ids : [] }));
  handle('group:set', async (id, name) => instances.setGroup(id, name));
  handle('group:remove', async (name) => instances.removeGroup(String(name || '')));
  handle('inst:duplicate', async (id) => instances.duplicate(id));
  handle('inst:openFolder', async (id, sub) => {
    const p = sub ? path.join(instances.gameDir(id), sub) : instances.gameDir(id);
    fs.mkdirSync(p, { recursive: true });
    return shell.openPath(p);
  });
  handle('inst:log', async (id) => running.get(id)?.log || []);
  handle('inst:hints', async (id) => lastHints.get(String(id)) || []);
  handle('inst:kill', async (id) => {
    const r = running.get(id);
    if (r) r.killed = true; // stopped from Junction: not a crash
    if (r?.child) r.child.kill();
  });
  // --- the Crash Assistant: the last crash's answer, kept until a later session ends without crashing
  const instDirOf = (id) => path.dirname(instances.gameDir(String(id)));
  handle('crash:get', async (id) => crashfiles.loadCrash(instDirOf(id)));
  handle('crash:dismiss', async (id) => crashfiles.clearCrash(instDirOf(id)));
  const crashFile = async (id, rel) => { // only files inside the instance's game folder
    if (typeof rel !== 'string' || !rel) throw new Error('No file to open.');
    const p = safeJoin(instances.gameDir(String(id)), rel);
    if (!fs.existsSync(p)) throw new Error(`${rel} isn't there any more. It may have been moved or deleted.`);
    return p;
  };
  handle('crash:openReport', async (id) => {
    const rec = await crashfiles.loadCrash(instDirOf(id));
    const rel = rec?.files?.crashReport || rec?.files?.hsErr || rec?.files?.latestLog;
    if (!rel) throw new Error('This crash left no report. Open the Logs folder instead.');
    const err = await shell.openPath(await crashFile(id, rel));
    if (err) throw new Error(err);
  });
  handle('crash:openConfig', async (id, rel) => {
    const p = await crashFile(id, rel);
    const err = await shell.openPath(p);
    if (err) shell.showItemInFolder(p); // no program for that file type: show it in its folder
  });
  /** The instance's mods with their file paths and sha1 (for the Crash Assistant and the good-launch snapshot). */
  const modsWithHashes = async (id) => {
    const items = await instances.listContent(id, 'mod').catch(() => []);
    const idx = await instances.readIndex(id).catch(() => ({ files: {} }));
    return items.map((i) => ({ ...i, path: instances.contentPath(id, i.file, i.enabled), sha1: idx.files?.[i.file]?.sha1 || null }));
  };
  /** Works out why a session crashed and tells the window. Never throws: the game has already closed. */
  async function diagnoseCrash(id, inst, { since, output, code, files, playerName, snapshot }) {
    let rec;
    try {
      const mods = await modsWithHashes(id);
      // What changed since the last session that ended without crashing (null: there was none yet).
      const good = await modchanges.loadGoodLaunch(instDirOf(id));
      const changes = good ? modchanges.diffMods(good.mods, snapshot || modchanges.snapshotMods(mods)) : null;
      rec = await crashfiles.diagnose({
        gameDir: instances.gameDir(id), since, output, exitCode: code, mods, changes, files, cacheDir: ctx.paths.cache,
        names: [os.userInfo().username, playerName].filter(Boolean),
        meta: { instanceName: inst.name, mcVersion: inst.mcVersion, loader: inst.loader?.type && inst.loader.type !== 'vanilla' ? `${LOADER_NAMES[inst.loader.type] || inst.loader.type} ${inst.loader.version || ''}`.trim() : 'vanilla' },
      });
    } catch (e) {
      errorLog?.write('crash', `${inst.name}: the Crash Assistant failed: ${e.message}`);
      rec = { cause: 'unknown', title: "We couldn't pin down what crashed the game", short: 'cause unknown', explanation: 'Open the crash report or the Logs folder to see what happened.', modIds: [], mods: [], fixes: [], evidenceLines: [], confidence: 'low', at: Date.now(), exitCode: code, files: {}, summary: `Minecraft crashed in ${inst.name} (exit code ${code}).` };
    }
    await crashfiles.saveCrash(instDirOf(id), rec).catch(() => {});
    send('inst:crash', { id, name: inst.name, crash: rec });
  }
  // "Go back to <version>": the copy of a mod the last good launch ran with.
  handle('crash:rollback', async (id, rel, prev) => {
    if (running.has(id)) throw new Error('Close the game first.');
    const [file] = relList([rel]);
    if (!/^mods\/[^/\\]+$/.test(file)) throw new Error('That is not a mod file.');
    return ctx.tasks.run(`Going back to ${prev?.title || 'the old version'} ${prev?.version || ''}`.trim(), () => content.rollbackMod(id, file, prev), { instanceId: id, kind: 'update', icon: 'mod' });
  });
  // --- Find the culprit: turn half the mods off at a time until one is left (core/minecraft/culprit.js)
  const huntSetup = async (id) => {
    const inst = await instances.get(id);
    const items = (await instances.listContent(id, 'mod')).filter((m) => m.enabled);
    const files = items.map((m) => { let jar = null; try { jar = readJar(instances.contentPath(id, m.file, true)); } catch { jar = null; } return { rel: m.file, jar }; });
    const libraries = culprit.librariesOf(files, { loader: inst.loader?.type, mcVersion: inst.mcVersion, loaderVersion: inst.loader?.version });
    return culprit.startHunt({ mods: items, libraries });
  };
  const huntSetMany = (id) => (files, enabled) => content.setEnabledMany(id, files, enabled);
  handle('hunt:get', async (id) => culprit.loadHunt(instDirOf(id)));
  handle('hunt:preview', async (id) => {
    const inst = await instances.get(id);
    const s = await huntSetup(id);
    return { total: s.total, libraries: s.libraries, packMods: s.packMods, rounds: s.rounds, packName: inst.pack?.name || null };
  });
  handle('hunt:start', async (id) => {
    if (running.has(id)) throw new Error('Close the game first.');
    if (await culprit.loadHunt(instDirOf(id))) throw new Error('A test is already running for this instance.');
    const s = await huntSetup(id);
    return culprit.switchHunt(instDirOf(id), null, s, huntSetMany(id));
  });
  handle('hunt:answer', async (id, crashed) => {
    if (running.has(id)) throw new Error('Close the game first.');
    const s = await culprit.loadHunt(instDirOf(id));
    if (!s) throw new Error('There is no test running for this instance.');
    if (s.switching) throw new Error('The last step was interrupted. Stop the test to turn every mod back on, then start again.');
    return culprit.switchHunt(instDirOf(id), s, culprit.answerHunt(s, Boolean(crashed)), huntSetMany(id));
  });
  handle('hunt:stop', async (id) => {
    if (running.has(id)) throw new Error('Close the game first.');
    return culprit.stopHunt(instDirOf(id), huntSetMany(id));
  });
  // --- memory recommendations (per instance), the pre-launch range check and the Java version presets need
  const memoryInfo = async (inst) => {
    const gameDir = instances.gameDir(inst.id);
    let rec = null; // a failing recommendation must never break a page or a launch: "No recommendation" instead
    let scan = null;
    try {
      const pack = await memrec.readPackMemory(gameDir, inst);
      const totalMB = Math.floor(os.totalmem() / 1024 / 1024);
      scan = await memrec.scanInstance(gameDir);
      rec = memrec.recommend({ pack, ...scan, sessions: inst.memSessions, totalMB, name: inst.pack?.name || inst.name });
    } catch (e) { console.error('memory recommendation failed:', e.message); }
    const defaultMB = ctx.settings.get('memoryMax');
    const mode = memrec.memoryMode(inst);
    const effectiveMB = memrec.effectiveMB(inst, rec, defaultMB);
    // Measured, but this instance uses its own amount or the default: never changed, only a hint when it is clearly off.
    const hint = rec?.source === 'measured' && mode !== 'recommended' && Math.abs(rec.mb - effectiveMB) >= 1024
      ? `Your last ${rec.measured.sessions} sessions suggest ${memrec.gbText(rec.mb)}${rec.measured.more ? ` (${rec.measured.shortWhy})` : rec.measured.less ? ' (it never used more than half)' : ''}. Pick Recommended to use that.`
      : null;
    return { rec, mode, defaultMB, effectiveMB, hint, jarMB: scan?.jarMB ?? null };
  };
  handle('inst:memoryInfo', async (id) => memoryInfo(await instances.get(id)));
  handle('inst:memoryInfoAll', async () => {
    const out = {};
    for (const inst of await instances.list()) out[inst.id] = await memoryInfo(inst).catch(() => null);
    return out;
  });
  handle('inst:memoryCheck', async (id) => {
    const inst = await instances.get(id);
    const info = await memoryInfo(inst);
    return { check: memrec.checkAllocation(inst, info.rec, info.defaultMB), name: inst.name, packName: inst.pack?.name || inst.name };
  });
  const javaMajorOf = async (inst) => {
    if (inst.javaPath) {
      const r = await testJava(inst.javaPath).catch(() => null);
      if (r?.ok && r.major) return { major: r.major, own: true };
    }
    return { major: await majorForInstance(ctx, inst), own: false };
  };
  handle('inst:javaMajor', async (id) => javaMajorOf(await instances.get(id)));
  handle('inst:presets', async (id) => { const j = await javaMajorOf(await instances.get(id)); return { major: j.major, presets: memrec.presetsFor(j.major) }; });
  handle('inst:checkPreset', async (id, presetId) => memrec.checkPreset(String(presetId), (await javaMajorOf(await instances.get(id))).major));

  handle('inst:launch', async (id) => {
    if (running.has(id)) throw new Error('This instance is already running.');
    const stored = await instances.get(id);
    const memInfo = await memoryInfo(stored).catch(() => null);
    const inst = { ...stored, memoryMax: memInfo?.effectiveMB || stored.memoryMax };
    const entry = { state: 'preparing', log: [], child: null, windowMode: 'keep' };
    running.set(id, entry);
    send('inst:state', { id, state: 'preparing' });
    try {
      const creds = await accounts.launchCredentials();
      const prepared = await ctx.tasks.run(`Preparing ${inst.name}`, (t) => prepareInstance(ctx, inst, t.update), { instanceId: id, kind: 'prepare', icon: 'instance' });
      // Measuring memory: Java's own GC log, read after the game closes. Skipped when the flags don't fit this Java.
      const gameDir = instances.gameDir(id);
      let gcArgs = [];
      let gcOff = null;
      let javaMajor = null;
      try {
        const own = !path.resolve(prepared.java).toLowerCase().startsWith(path.resolve(ctx.paths.runtimes).toLowerCase() + path.sep);
        const tested = own ? await testJava(prepared.java).catch(() => null) : null;
        javaMajor = own ? (tested?.ok ? tested.major : null) : javaMajorFor(prepared.version);
        const plan = gclog.gcLogPlan(javaMajor, { userArgs: `${ctx.settings.get('jvmArgs') || ''} ${inst.jvmArgs || ''}`, vendor: tested?.summary || '' });
        gcArgs = plan.args;
        gcOff = plan.why;
        if (gcArgs.length) await gclog.clearGcLog(gameDir);
      } catch (e) { gcArgs = []; gcOff = `could not be set up: ${e.message}`; }
      memLog?.write('memory', gcArgs.length ? `${inst.name}: launch with GC logging (Java ${javaMajor}): ${gcArgs.join(' ')}` : `${inst.name}: launch without GC logging: ${gcOff}`);
      // The mods this session runs with: kept as the last good launch if it ends without crashing (not during a culprit hunt).
      entry.snapshot = modchanges.snapshotMods(await modsWithHashes(id));
      const sessionStart = Date.now(); // files written from now on belong to this session
      let pending = [];
      let flushTimer = null;
      const flush = () => { flushTimer = null; if (pending.length) { send('inst:log', { id, lines: pending }); pending = []; } };
      lastHints.set(id, []);
      const detector = createHintDetector();
      const addHint = async (hint) => {
        const items = await instances.listContent(id, 'mod').catch(() => []);
        const full = attachFiles(hint, items);
        lastHints.get(id)?.push(full);
        send('inst:hint', { id, name: inst.name, hint: full });
      };
      const onLog = (line) => {
        const hint = detector.push(line);
        if (hint) addHint(hint).catch(() => {});
        if (!entry.oom) { const kind = gclog.oomKind(line); if (kind) { entry.oom = kind; entry.oomLine = line.slice(0, 300); } }
        entry.log.push(line);
        if (entry.log.length > 8000) entry.log.splice(0, entry.log.length - 6000);
        pending.push(line);
        if (!flushTimer) flushTimer = setTimeout(flush, 150);
      };
      entry.child = await launch(ctx, inst, prepared, creds, {
        gameDir,
        extraJvmArgs: gcArgs,
        onLog,
        onExit: async ({ code, crashReport, playedMs }) => {
          const last = detector.end();
          if (last) await addHint(last).catch(() => {});
          flush();
          running.delete(id);
          const cur = await instances.get(id).catch(() => null);
          let memSessions;
          try { // a short summary of how much memory this session used (the last five are kept)
            const { session, why } = await gclog.finishSession(gameDir, { logging: gcArgs.length > 0, notLogged: gcOff, minutes: playedMs / 60000, xmxMB: Number(inst.memoryMax) || ctx.settings.get('memoryMax'), javaMajor, jarMB: memInfo?.jarMB ?? null, oom: entry.oom });
            if (session) memSessions = gclog.addSession(cur?.memSessions, session);
            memLog?.write('memory', `${inst.name}: ${why}${entry.oomLine ? ` · out of memory seen in: ${entry.oomLine}` : ''}`);
          } catch (e) { memLog?.write('memory', `${inst.name}: reading the GC log failed: ${e.message}`); }
          if (cur) await instances.update(id, { playtimeMs: (cur.playtimeMs || 0) + playedMs, ...(memSessions ? { memSessions } : {}) });
          else if (memSessions) memLog?.write('memory', `${inst.name}: the instance is gone, session not saved`);
          send('inst:state', { id, state: null, exit: { code, crashReport } });
          try { // the Crash Assistant: a crash gets a plain-words answer; a clean session clears the last one
            const files = await crashfiles.findCrashFiles(gameDir, sessionStart);
            const crashed = crashfiles.sessionCrashed({ code, killed: entry.killed, files });
            const hunt = await culprit.loadHunt(instDirOf(id)).catch(() => null);
            if (hunt && hunt.phase !== 'done') { // a culprit-hunt test: ask "Did it crash?", keep the original crash card
              hunt.lastExit = { crashed, killed: Boolean(entry.killed), at: Date.now() };
              await culprit.saveHunt(instDirOf(id), hunt);
              send('inst:hunt', { id, name: inst.name, hunt });
            } else if (crashed) {
              diagnoseCrash(id, cur || inst, { since: sessionStart, output: entry.log, code, files, playerName: creds.name, snapshot: entry.snapshot });
            } else if (!entry.killed) {
              await crashfiles.clearCrash(instDirOf(id));
              await modchanges.saveGoodLaunch(instDirOf(id), entry.snapshot).catch(() => {});
              send('inst:crash', { id, name: inst.name, crash: null });
            }
          } catch { /* the game has closed; nothing more to do */ }
          if (!win || win.isDestroyed()) {
            if (running.size === 0) app.quit(); // window was closed while playing
          } else if (entry.windowMode === 'hide' && !win.isVisible()) {
            win.show();
          } else if (entry.windowMode === 'minimize' && win.isMinimized()) {
            win.restore();
          }
        },
      });
      entry.state = 'running';
      await instances.update(id, { lastPlayed: Date.now() });
      if (running.get(id) !== entry) return true; // it has already closed again: saying "running" now would leave Stop on the page
      send('inst:state', { id, state: 'running' });
      entry.windowMode = ctx.settings.get('onLaunch') || 'keep'; // what to do with Junction's window while the game runs
      if (win && !win.isDestroyed()) {
        if (entry.windowMode === 'hide') win.hide();
        else if (entry.windowMode === 'minimize') win.minimize();
      }
      return true;
    } catch (e) {
      running.delete(id);
      send('inst:state', { id, state: null, error: e.message });
      throw e;
    }
  });

  // --- content
  handle('content:list', async (id, type) => instances.listContent(id, type));
  // A linked modpack's own files: only the pack changes them (turning one off is still allowed).
  const refuseLocked = async (id, rels, what) => {
    const locked = await content.lockedRels(id, rels);
    if (!locked.length) return;
    const inst = await instances.get(id);
    throw new Error(`${locked.length === 1 ? `${path.basename(locked[0])} is` : `${locked.length} of these files are`} part of ${inst.pack.name}, so ${what}. You can turn ${locked.length === 1 ? 'it' : 'them'} off instead, or unlink the modpack in Settings.`);
  };
  handle('content:remove', async (id, rels) => { await refuseLocked(id, rels, "they can't be removed here"); return content.removeFiles(id, rels); });
  handle('content:toggle', async (id, rel, enabled) => content.setEnabled(id, rel, enabled));
  handle('content:pin', async (id, rel, pinned) => { await refuseLocked(id, [rel], 'they follow the pack\'s versions'); return content.setPinned(id, rel, pinned); });
  // Bulk actions for the selection bar: one call per action, at most one content.json write each.
  const relList = (rels) => {
    if (!Array.isArray(rels) || rels.some((r) => typeof r !== 'string')) throw new Error('Nothing selected.');
    return [...new Set(rels)];
  };
  handle('content:toggleMany', async (id, rels, enabled) => content.setEnabledMany(id, relList(rels), Boolean(enabled)));
  handle('content:pinMany', async (id, rels, pinned) => { await refuseLocked(id, relList(rels), 'they follow the pack\'s versions'); return content.setPinnedMany(id, relList(rels), Boolean(pinned)); });
  handle('content:counts', async (id) => {
    const out = {};
    for (const t of ['mod', 'resourcepack', 'shader', 'datapack']) out[t] = (await instances.listContent(id, t)).length;
    return out;
  });
  handle('content:authors', async (id) => packlink.authors(id));
  handle('content:copyList', async (id, rels) => {
    const md = await content.markdownList(id, relList(rels));
    clipboard.writeText(md);
    return { count: md ? md.split('\n').length : 0 };
  });
  handle('content:refreshSides', async (id) => content.refreshSides(id));
  handle('content:sendToInstance', async (id, rels, targetId) => {
    const list = relList(rels);
    if (running.has(targetId)) throw new Error('Close the game on the target instance before sending mods to it.');
    const r = await ctx.tasks.run(`Sending ${list.length} file${list.length === 1 ? '' : 's'}`, (t) => content.sendToInstance(id, list, targetId, { report: t.update }), { instanceId: targetId, kind: 'mod', icon: 'mod' });
    return { ...r, blockedSession: startBlockedSession(targetId, r.blocked) };
  });
  const pendingAdds = new Map();
  handle('content:addFiles', async (id, type) => {
    const filters = type === 'mod' ? [{ name: 'Mods', extensions: ['jar'] }] : [{ name: 'Packs', extensions: ['zip'] }];
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters });
    if (r.canceled) return { added: [], rejected: [] };
    // Mods this instance could never load are turned away first: "Install anyway" is only for files Junction doesn't know.
    const { ok, rejected } = await content.screenLocalFiles(id, r.filePaths, type);
    if (!ok.length) return { added: [], rejected };
    const scan = await ctx.tasks.run('Checking files', () => content.scanLocalFiles(ok), { instanceId: id }).catch(() => null);
    if (hasFindings(scan)) {
      const token = crypto.randomUUID();
      pendingAdds.set(token, { id, type, paths: ok });
      return { added: [], rejected, confirmUnknown: describeUnknown(scan), token };
    }
    const done = await ctx.tasks.run('Adding files', () => content.addLocalFiles(id, ok, type), { instanceId: id });
    return { added: done.added, rejected: [...rejected, ...done.rejected] };
  });
  // The user said "Install anyway" for files picked in content:addFiles.
  handle('content:addPending', async (token) => {
    const p = pendingAdds.get(token);
    if (!p) throw new Error('That choice has expired. Pick the files again.');
    pendingAdds.delete(token);
    return ctx.tasks.run('Adding files', () => content.addLocalFiles(p.id, p.paths, p.type), { instanceId: p.id });
  });
  handle('content:removed', async (id) => content.removedFiles(id));
  handle('content:findPage', async (id, rel) => content.findPage(id, relList([rel])[0]));
  handle('content:identify', async (id, rels) => ctx.tasks.run('Identifying files', (t) => content.identify(id, Array.isArray(rels) ? relList(rels) : null, t.update), { instanceId: id }));
  handle('content:checkUpdates', async (id) => {
    const r = await ctx.tasks.run('Checking for updates', () => content.checkUpdates(id), { instanceId: id });
    home.record(id, r.filter((u) => !u.error).length).catch(() => {}); // keeps Home's "Updates available" in step
    return r;
  });
  const homeView = async (d) => { const added = await instances.addedCounts().catch(() => ({})); return ({ ...d, recent: d.recent.map((i) => ({ ...withState(i), addedCount: added[i.id] || 0 })), updates: d.updates.map((u) => ({ ...u, iconSrc: withState({ ...u, id: u.instanceId }).iconSrc })) }); };
  // Cached update info for the badges on instance cards (no network): { [instanceId]: { count, pack: versionName|null } }
  handle('home:badges', async () => Object.fromEntries((await home.state()).updates.map((u) => [u.instanceId, { count: u.count, pack: u.pack, pack2: u.pack2 }])));
  handle('quick:mods', async () => instances.modIndex());
  // ---- appearance: the background picture lives in <data>/appearance (copied there, never linked)
  const dropBackgrounds = () => { try { for (const f of fs.readdirSync(bgDir())) if (BG_FILE.test(f)) fs.rmSync(path.join(bgDir(), f), { force: true }); } catch { /* nothing there yet */ } };
  handle('appearance:pickBackground', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const src = r.filePaths[0];
    const ext = path.extname(src).toLowerCase().replace('.jpeg', '.jpg');
    const st = fs.statSync(src);
    if (!st.isFile() || st.size > 25 * 1024 * 1024) throw new Error('Pick a picture under 25 MB (PNG, JPG, WebP or GIF).');
    fs.mkdirSync(bgDir(), { recursive: true });
    dropBackgrounds();
    fs.copyFileSync(src, path.join(bgDir(), `background${ext}`));
    return ctx.settings.update({ appearance: { backgroundFile: `background${ext}`, backgroundVersion: Date.now() } });
  });
  handle('appearance:clearBackground', async () => { dropBackgrounds(); return ctx.settings.update({ appearance: { backgroundFile: null } }); });
  handle('appearance:reset', async () => { dropBackgrounds(); return ctx.settings.update({ appearance: { ...DEFAULT_APPEARANCE, themeCardDismissed: Boolean(ctx.settings.get('appearance')?.themeCardDismissed) } }); }); // the Home card never comes back
  // The window's own background: its colour (no flash before the page loads) and, on Windows 11, the Mica material behind translucent panels.
  handle('appearance:window', async (o) => { applyWindowLook({ translucent: Boolean(o?.translucent), light: Boolean(o?.light), bg: String(o?.bg || '') }); });
  handle('appearance:exportTheme', async (a) => {
    const theme = Themes.exportTheme(normalizeAppearance(a));
    const r = await dialog.showSaveDialog(win, { title: 'Export theme', defaultPath: 'junction-theme.json', filters: [{ name: 'Junction theme', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, `${JSON.stringify(theme, null, 2)}
`);
    return true;
  });
  handle('appearance:importTheme', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import theme', properties: ['openFile'], filters: [{ name: 'Junction theme', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const st = fs.statSync(r.filePaths[0]);
    if (!st.isFile() || st.size > 64 * 1024) throw new Error('That file is too big to be a Junction theme.');
    return Themes.parseThemeFile(fs.readFileSync(r.filePaths[0], 'utf8'));
  });
  handle('appearance:zoom', async (pct) => { win?.webContents.setZoomFactor(Math.min(1.25, Math.max(0.9, Number(pct) / 100 || 1))); });
  handle('news:get', async () => news.state());
  handle('news:refresh', async (opts) => news.refresh(opts || {}));
  handle('home:state', async () => homeView(await home.state()));
  handle('home:refresh', async (opts) => { await home.refresh(opts || {}); return await homeView(await home.state()); });
  handle('content:applyUpdates', async (id, updates) => {
    if (running.has(id)) throw new Error('Close the game before updating its mods.');
    const r = await ctx.tasks.run(`Updating ${updates.length} files`, (t) => content.applyUpdates(id, updates, t.update), { instanceId: id, kind: 'update', icon: 'mod' });
    home.record(id, 0).catch(() => {});
    return { ...r, blockedSession: startBlockedSession(id, r.blocked) };
  });
  handle('content:updateCandidates', async (id, q) => content.updateCandidates(id, q));
  handle('content:updateHistory', async (id) => content.updateHistory(id));
  handle('content:undoUpdate', async (id, stamp) => {
    if (running.has(id)) throw new Error('Close the game before undoing an update.');
    return ctx.tasks.run('Undoing update', () => content.undoUpdate(id, stamp), { instanceId: id });
  });
  handle('content:install', async (id, { source, projectId, type, versionId, title }) => {
    const r = await ctx.tasks.run(`Installing ${title || 'content'}`, (t) => content.installProject(id, { source, id: projectId }, type, { versionId, report: t.update }), { instanceId: id, kind: 'mod', icon: 'mod' });
    return { ...r, blockedSession: startBlockedSession(id, r.blocked) };
  });
  handle('content:installed', async (id) => content.installedInfo(id));
  handle('content:compatible', async (id, source, projectId, type) => {
    const inst = await instances.get(id);
    return content.compatibleVersions(source, projectId, inst, type);
  });

  // --- browse
  handle('browse:search', async (params) => searchAll(ctx, sources, params));
  handle('browse:categories', async (type) => categoriesFor(ctx, sources, String(type || 'mod')));
  handle('browse:project', async (source, id) => {
    // Mojang's version list (cached) groups the versions; never wait long for it.
    const known = Promise.race([listGameVersions(ctx).then((l) => l.map((v) => v.id)), new Promise((r) => setTimeout(() => r(null), 1500))]).catch(() => null);
    const p = source === 'modrinth' ? await sources.modrinth.project(id) : await sources.curseforge.project(id);
    return { ...p, bodyHtml: descriptionHtml(p), body: undefined, info: projectInfo(p, { known: await known }), pictures: galleryOf(p) };
  });
  // Modrinth's creators and newest file: asked for after the window is open, cached per project.
  handle('browse:projectExtras', async (source, id) => projectExtras(sources, String(source), String(id)));
  handle('browse:versions', async (source, id, filters = {}) => {
    const loaders = filters.loader ? (compatibleLoaders(filters.loader, filters.gameVersion).length ? compatibleLoaders(filters.loader, filters.gameVersion) : [filters.loader]) : undefined;
    const list = await sources[source].versions(id, { gameVersion: filters.gameVersion || undefined, loaders: filters.type === 'mod' ? loaders : undefined });
    return list.slice(0, 200).map((v) => ({ ...v, changelog: undefined }));
  });

  // Which version each site would install, for the "Install from…" window.
  handle('browse:compareSources', async ({ alts, type, instanceId }) => {
    const inst = instanceId && type !== 'modpack' ? await instances.get(instanceId) : null;
    return compareSources({
      alts, type, mcVersion: inst?.mcVersion,
      loadVersions: (source, id) => (inst ? content.compatibleVersions(source, id, inst, type) : sources[source].versions(id, {})),
    });
  });

  // --- modpacks
  // A CurseForge pack zip the author only allows from their website. Nothing here runs a task that fails: the handler answers
  // { blockedPack }, the window asks for the download (pack:watchBlocked) and then asks again.
  // The cache and the Downloads folder are looked through first: the window only asks when the file really isn't there.
  const manualPack = async (ref) => {
    const r = await modpacks.resolveManual(ref || {}, app.getPath('downloads'));
    return { file: r.file || null, ask: r.need ? { blockedPack: r.need } : null, used: r.file?.from === 'downloads' ? r.file.name : null };
  };
  // A version the site lists for another loader or Minecraft version (`clash`.blocked says so) stops here, before any download.
  const refuseEarly = (clash) => { if (clash) throw new Error(`${clash.blocked} Nothing was changed.`); };
  const packRef = (inst, versionId = inst.pack?.versionId) => ({ source: inst.pack?.source, projectId: inst.pack?.projectId, versionId });
  handle('pack:watchBlocked', async ({ source, projectId, versionId }) => {
    if (source !== 'curseforge') throw new Error('Only CurseForge files are downloaded by hand.');
    const info = await modpacks.missingArchive({ source, projectId, versionId });
    if (!info) return { ready: true };
    const sessionId = shortId(8);
    const accept = { acceptManualFile: (_inst, item, file) => modpacks.acceptPackZip(item, file) };
    const w = new BlockedWatcher(accept, null, [{ ...info, title: info.packName }], app.getPath('downloads'));
    w.on('update', (status) => send('blocked:update', { sessionId, status }));
    w.on('complete', () => send('blocked:complete', { sessionId }));
    blockedSessions.set(sessionId, w);
    w.start();
    return { sessionId, downloadsDir: app.getPath('downloads') };
  });
  /**
   * Before a modpack install or update: if it would leave the drive with under 10% or 5 GB free, ask.
   * `estimate` returns the bytes it will write (or null when that can't be told, which never blocks).
   */
  const roomForPack = async (estimate) => {
    let needed = null;
    try { needed = await estimate(); } catch { return true; } // the install itself reports real problems
    if (needed == null) return true;
    const a = await checkSpace(ctx, needed);
    if (!a || !a.low) return true;
    const r = await dialog.showMessageBox(win, {
      type: 'warning', title: 'Low disk space', noLink: true,
      message: a.notEnough ? 'There may not be enough free space for this modpack' : 'This modpack will leave your drive nearly full',
      detail: `${a.message}\n\nJunction keeps its data on this drive:\n${ctx.root}`,
      buttons: ['Install anyway', 'Cancel'], defaultId: 1, cancelId: 1,
    });
    return r.response === 0;
  };
  // Files that aren't on Modrinth or CurseForge get a warning first, shown by the renderer in Junction's own dark dialog.
  // The handlers answer { confirmUnknown } and the renderer asks again with the user's answer. No wording says a file is safe.
  handle('storage:space', async () => {
    const d = await diskSpace(ctx.root);
    return { path: ctx.root, ...(d || { free: null, total: null }), minFreeBytes: MIN_FREE_BYTES, minFreePercent: MIN_FREE_PERCENT };
  });
  handle('pack:installFromSource', async (opts) => {
    const zip = await manualPack({ ...opts, versionId: opts.versionId || (opts.source === 'curseforge' ? (await modpacks.lookupPack(opts.source, opts.projectId)).version.id : null) });
    if (zip.ask) return zip.ask;
    const scan = await modpacks.scanFromSource(opts).catch(() => null);
    if (hasFindings(scan) && !opts.acceptUnknown) return { confirmUnknown: describeUnknown(scan) };
    if (!(await roomForPack(() => modpacks.estimateFromSource(opts)))) return { cancelled: true };
    const r = await ctx.tasks.run(`Installing ${opts.title || 'modpack'}`, async (t) => {
      const res = await modpacks.installFromSource({ ...opts, report: t.update });
      try { await packlink.label(res.instance.id); } catch (e) { res.warnings = [...(res.warnings || []), `Couldn't sort pack content from your additions yet: ${e.message}`]; }
      return res;
    }, { kind: 'modpack', icon: 'pack', heavy: true, createsInstance: true });
    return { ...r, usedDownload: zip.used, blockedSession: startBlockedSession(r.instance.id, r.blocked) };
  });
  handle('pack:importFile', async (filePath, acceptUnknown = false) => {
    let file = filePath;
    if (!file) {
      const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Modpacks', extensions: ['mrpack', 'zip'] }] });
      if (r.canceled) return null;
      [file] = r.filePaths;
    }
    const scan = await modpacks.scanArchive(file).catch(() => null);
    if (hasFindings(scan) && acceptUnknown !== true) return { confirmUnknown: describeUnknown(scan), file };
    if (!(await roomForPack(() => modpacks.estimateArchive(file)))) return null;
    const r = await ctx.tasks.run(`Importing ${path.basename(file)}`, (t) => modpacks.installFile(file, { report: t.update }), { kind: 'modpack', icon: 'pack', heavy: true, createsInstance: true });
    return { ...r, blockedSession: startBlockedSession(r.instance.id, r.blocked) };
  });
  // Files a pack install couldn't download (kept in content.json so they can be retried), and repairing a pack.
  handle('content:failed', async (id) => modpacks.failedDownloads(id));
  handle('content:retryFailed', async (id) => {
    if (running.has(id)) throw new Error('Close the game before retrying downloads for it.');
    return ctx.tasks.run('Retrying failed downloads', (t) => modpacks.retryFailed(id, { report: t.update }), { instanceId: id, kind: 'repair', icon: 'pack' });
  });
  handle('pack:repair', async (id) => {
    if (running.has(id)) throw new Error('Close the game before repairing its modpack.');
    const inst = await instances.get(id);
    const zip = await manualPack(packRef(inst));
    if (zip.ask) return zip.ask;
    const r = await ctx.tasks.run(`Repairing ${inst.name}`, async (t) => {
      const res = await modpacks.repair(id, { report: t.update });
      await packlink.remember(id).catch(() => {}); // the pack version's record, for exact updates later
      return res;
    }, { instanceId: id, kind: 'repair', icon: 'pack', heavy: true });
    return { ...r, usedDownload: zip.used, blockedSession: startBlockedSession(id, r.blocked) };
  });
  handle('pack:checkUpdate', async (id) => {
    const u = await packlink.checkUpdate(id);
    home.recordPack(id, u).catch(() => {});
    return u;
  });
  // Linked modpacks: labels, the page's header and changelog, review + update / switch / reinstall, undo, unlink.
  handle('pack:label', async (id, force = false) => {
    if (!force && !(await packlink.needsLabels(id))) {
      // Labels are for this version, but a pack file may still be listed as yours: the pack record puts it back (no network).
      const fixed = await packlink.repairLabels(id).catch(() => ({ moved: 0, titles: [] }));
      // An instance from before pack records gets one while its zip is still cached; the next visit can repair from it.
      packlink.recordFromCache(id).catch(() => {});
      return { skipped: true, repaired: fixed.moved, repairedTitles: fixed.titles };
    }
    // A zip only the user can download: nothing to sort from, and no error to show (the install labelled the pack's files already).
    if ((await manualPack(packRef(await instances.get(id)))).ask) return { skipped: true };
    return ctx.tasks.run('Sorting pack content from your additions', () => packlink.label(id), { instanceId: id, kind: 'other', icon: 'pack' });
  });
  const packInfoCache = new Map();
  handle('pack:info', async (id) => {
    const inst = await instances.get(id);
    const key = `${inst.pack?.source}:${inst.pack?.projectId}`;
    const hit = packInfoCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60e3) return hit.info;
    const info = await packlink.info(id);
    // The blurred header picture comes through the main process as a data URL (checked type and size).
    if (info?.banner) {
      try {
        const res = await ctx.http.request(info.banner, { retries: 1, timeout: 15000 });
        const type = String(res.headers.get('content-type') || '').split(';')[0].trim();
        const buf = Buffer.from(await res.arrayBuffer());
        info.banner = /^image\/(png|jpeg|webp|gif)$/.test(type) && buf.length < 4 * 1024 * 1024 ? `data:${type};base64,${buf.toString('base64')}` : null;
      } catch { info.banner = null; }
    }
    packInfoCache.set(key, { at: Date.now(), info });
    return info;
  });
  handle('pack:versions', async (id) => packlink.versions(id));
  handle('pack:changelog', async (id) => (await packlink.changelog(id)).map((v) => ({ ...v, html: v.bodyFormat === 'markdown' ? marked.parse(v.body || '', { gfm: true }) : v.body, body: undefined })));
  handle('pack:preview', async (id, versionId) => {
    const inst = await instances.get(id);
    // A version that can't run next to the second pack is refused from its listing: nobody is asked to download it first.
    if (await packlink.listedClash(inst, versionId)) return packlink.preview(id, versionId);
    const target = await manualPack(packRef(inst, versionId));
    if (target.ask) return target.ask;
    await manualPack(packRef(inst)).catch(() => {}); // the installed version's zip too, if it happens to be in Downloads: an exact comparison
    const p = await ctx.tasks.run('Comparing modpack versions', () => packlink.preview(id, versionId), { instanceId: id, kind: 'other', icon: 'pack' });
    return { ...p, usedFile: target.file };
  });
  handle('pack:apply', async (id, versionId, opts = {}) => {
    if (running.has(id)) throw new Error('Close the game before changing its modpack.');
    const inst = await instances.get(id);
    const action = opts.action === 'reinstall' ? 'reinstall' : 'update';
    const p = inst.pack;
    refuseEarly(await packlink.listedClash(inst, versionId));
    const zip = await manualPack(packRef(inst, versionId));
    if (zip.ask) return zip.ask;
    await manualPack(packRef(inst)).catch(() => {});
    if (!(await roomForPack(() => (['modrinth', 'curseforge'].includes(p?.source) ? modpacks.estimateFromSource({ source: p.source, projectId: p.projectId, versionId }) : null)))) return { cancelled: true };
    const title = action === 'reinstall' ? `Reinstalling ${inst.pack.name}` : `Updating ${inst.name}`;
    const r = await ctx.tasks.run(title, (t) => packlink.applyVersion(id, versionId, { action, exact: typeof opts.exact === 'boolean' ? opts.exact : undefined, keepAdditions: opts.keepAdditions !== false, keepDisabled: action === 'update', removeCovered: Array.isArray(opts.removeCovered) ? opts.removeCovered.map(String) : [], keepCovered: Array.isArray(opts.keepCovered) ? opts.keepCovered.map(String) : [], report: t.update }), { instanceId: id, kind: 'update', icon: 'pack', heavy: true });
    packInfoCache.clear();
    packlink.checkUpdate(id).then((u) => home.recordPack(id, u)).catch(() => {});
    return { ...r, usedDownload: zip.used, blockedSession: startBlockedSession(id, r.blocked) };
  });
  handle('pack:update', async (id, versionId) => {
    if (running.has(id)) throw new Error('Close the game before changing its modpack.');
    const inst = await instances.get(id);
    refuseEarly(await packlink.listedClash(inst, versionId));
    const zip = await manualPack(packRef(inst, versionId));
    if (zip.ask) return zip.ask;
    const r = await ctx.tasks.run(`Updating ${inst.name}`, (t) => packlink.applyVersion(id, versionId, { report: t.update }), { instanceId: id, kind: 'update', icon: 'pack', heavy: true });
    return { ...r, blockedSession: startBlockedSession(id, r.blocked) };
  });
  handle('pack:history', async (id) => packlink.history(id));
  handle('pack:undo', async (id, stamp) => {
    if (running.has(id)) throw new Error('Close the game before undoing.');
    return ctx.tasks.run('Undoing modpack change', () => packlink.undo(id, stamp), { instanceId: id, kind: 'update', icon: 'pack' });
  });
  handle('pack:restoreFile', async (id, rel) => {
    const target = await instances.get(id);
    const fromZip = !(await instances.readIndex(id)).files[rel]?.packFile?.urls?.length; // the file comes out of the pack zip itself
    const ask = fromZip ? (await manualPack(packRef(target))).ask : null;
    if (ask) return ask;
    if (running.has(id)) throw new Error('Close the game first.');
    return ctx.tasks.run(`Restoring ${path.basename(String(rel))}`, () => packlink.restoreFile(id, String(rel)), { instanceId: id, kind: 'repair', icon: 'pack' });
  });
  handle('pack:unlink', async (id) => {
    const inst = await instances.get(id);
    if (!inst.pack) return withState(inst);
    home.recordPack(id, null).catch(() => {});
    home.recordPack2(id, null).catch(() => {});
    if (inst.pack2) await secondpack.unlink(id); // the second pack only works on top of the main one: its files become yours too
    return withState(await instances.update(id, { pack: null, unlinkedPack: inst.pack }));
  });

  // Second linked modpack: link a template layer (convert), add its missing files, its own version changes (v0.2.8), unlink it.
  const pack2Ref = (inst, versionId = inst.pack2?.versionId) => ({ source: inst.pack2?.source, projectId: inst.pack2?.projectId, versionId });
  const cleanRef = (ref) => ({ source: String(ref?.source || ''), projectId: String(ref?.projectId ?? ''), versionId: String(ref?.versionId ?? ''), name: ref?.name ? String(ref.name) : null });
  handle('pack2:candidates', async (id) => secondpack.candidates(id));
  handle('pack2:versions', async (id, ref) => secondpack.versions(id, cleanRef(ref)));
  handle('pack2:summary', async (id) => secondpack.summary(id));
  handle('pack2:convertPreview', async (id, ref) => {
    const r = cleanRef(ref);
    if (!['modrinth', 'curseforge'].includes(r.source)) throw new Error('That pack is not from Modrinth or CurseForge.');
    if (await secondpack.convertClash(id, r)) return secondpack.convertPreview(id, r);
    const zip = await manualPack(r);
    if (zip.ask) return zip.ask;
    return ctx.tasks.run('Comparing the template with the modpack', () => secondpack.convertPreview(id, r), { instanceId: id, kind: 'other', icon: 'pack' });
  });
  handle('pack2:convert', async (id, ref, opts = {}) => {
    if (running.has(id)) throw new Error('Close the game first.');
    const r = await secondpack.convert(id, cleanRef(ref), { expectMoves: opts.expectMoves ?? null });
    return { ...r, instance: withState(await instances.get(id)) };
  });
  handle('pack2:missingPreview', async (id) => {
    const inst = await instances.get(id);
    const zip = await manualPack(pack2Ref(inst));
    if (zip.ask) return zip.ask;
    return ctx.tasks.run(`Checking ${inst.pack2?.name || 'the second pack'}`, () => secondpack.missingPreview(id), { instanceId: id, kind: 'other', icon: 'pack' });
  });
  handle('pack2:addMissing', async (id, expect = null) => {
    if (running.has(id)) throw new Error('Close the game before changing its modpack.');
    const inst = await instances.get(id);
    const zip = await manualPack(pack2Ref(inst));
    if (zip.ask) return zip.ask;
    const r = await ctx.tasks.run(`Adding ${inst.pack2?.name || 'second pack'} files`, (t) => secondpack.addMissing(id, { expect, report: t.update }), { instanceId: id, kind: 'update', icon: 'pack', heavy: true });
    return { ...r, usedDownload: zip.used, blockedSession: startBlockedSession(id, r.blocked) };
  });
  handle('pack2:icon', async (id) => secondpack.icon(id));
  handle('pack2:checkUpdate', async (id) => {
    const inst = await instances.get(id);
    const u = await secondpack.checkUpdate(id);
    home.recordPack2(id, u, inst.pack2?.projectId).catch(() => {});
    return u;
  });
  handle('pack2:versionList', async (id) => secondpack.versionList(id));
  handle('pack2:updatePreview', async (id, versionId) => {
    const inst = await instances.get(id);
    if (await secondpack.updateClash(id, String(versionId))) return secondpack.updatePreview(id, String(versionId));
    const target = await manualPack(pack2Ref(inst, String(versionId)));
    if (target.ask) return target.ask;
    await manualPack(pack2Ref(inst)).catch(() => {}); // the installed version's zip too, if it is in Downloads: an exact comparison
    const p = await ctx.tasks.run(`Comparing ${inst.pack2?.name || 'second pack'} versions`, () => secondpack.updatePreview(id, String(versionId)), { instanceId: id, kind: 'other', icon: 'pack' });
    return { ...p, usedFile: target.file };
  });
  handle('pack2:apply', async (id, versionId, opts = {}) => {
    if (running.has(id)) throw new Error('Close the game before changing its modpack.');
    const inst = await instances.get(id);
    refuseEarly(await secondpack.updateClash(id, String(versionId)));
    const zip = await manualPack(pack2Ref(inst, String(versionId)));
    if (zip.ask) return zip.ask;
    await manualPack(pack2Ref(inst)).catch(() => {});
    const expect = opts.expect && typeof opts.expect === 'object' ? { add: Number(opts.expect.add), remove: Number(opts.expect.remove) } : null;
    const r = await ctx.tasks.run(`Updating ${inst.pack2?.name || 'second pack'} in ${inst.name}`, (t) => secondpack.applyVersion(id, String(versionId), { exact: typeof opts.exact === 'boolean' ? opts.exact : undefined, expect, report: t.update }), { instanceId: id, kind: 'update', icon: 'pack', heavy: true });
    const now = await instances.get(id);
    secondpack.checkUpdate(id).then((u) => home.recordPack2(id, u, now.pack2?.projectId)).catch(() => {});
    return { ...r, usedDownload: zip.used, blockedSession: startBlockedSession(id, r.blocked) };
  });
  // "Update both" (v0.2.9): one combined review, then one task with one backup (one Undo for both packs).
  const bothZips = async (inst, mainVersionId, secondVersionId) => {
    const a = await manualPack(packRef(inst, String(mainVersionId)));
    if (a.ask) return { ask: a.ask };
    const b = await manualPack(pack2Ref(inst, String(secondVersionId)));
    if (b.ask) return { ask: b.ask };
    await manualPack(packRef(inst)).catch(() => {}); // the installed versions' zips too, if they are in Downloads: exact comparisons
    await manualPack(pack2Ref(inst)).catch(() => {});
    return { files: [a.file, b.file].filter(Boolean), used: [a.used, b.used].filter(Boolean) };
  };
  handle('pack2:bothPreview', async (id, mainVersionId, secondVersionId) => {
    const inst = await instances.get(id);
    if (await secondpack.bothClash(id, String(mainVersionId), String(secondVersionId))) return secondpack.bothPreview(id, String(mainVersionId), String(secondVersionId));
    const zips = await bothZips(inst, mainVersionId, secondVersionId);
    if (zips.ask) return zips.ask;
    const p = await ctx.tasks.run(`Comparing ${inst.pack?.name || 'pack'} and ${inst.pack2?.name || 'second pack'} versions`, () => secondpack.bothPreview(id, String(mainVersionId), String(secondVersionId)), { instanceId: id, kind: 'other', icon: 'pack' });
    return { ...p, usedFiles: zips.files };
  });
  handle('pack2:bothApply', async (id, mainVersionId, secondVersionId, opts = {}) => {
    if (running.has(id)) throw new Error('Close the game before changing its modpacks.');
    const inst = await instances.get(id);
    const no = await secondpack.bothClash(id, String(mainVersionId), String(secondVersionId));
    refuseEarly(no && { blocked: no.blocked.main || no.blocked.second });
    const zips = await bothZips(inst, mainVersionId, secondVersionId);
    if (zips.ask) return zips.ask;
    const p = inst.pack;
    if (!(await roomForPack(() => (['modrinth', 'curseforge'].includes(p?.source) ? modpacks.estimateFromSource({ source: p.source, projectId: p.projectId, versionId: String(mainVersionId) }) : null)))) return { cancelled: true };
    const bool = (v) => (typeof v === 'boolean' ? v : undefined);
    const expect = opts.expect && typeof opts.expect === 'object' ? { add: Number(opts.expect.add), remove: Number(opts.expect.remove) } : null;
    const strs = (a) => (Array.isArray(a) ? a.map(String) : []);
    const r = await ctx.tasks.run(`Updating both packs in ${inst.name}`, (t) => secondpack.bothApply(id, String(mainVersionId), String(secondVersionId), {
      exactMain: bool(opts.exactMain), exactSecond: bool(opts.exactSecond), expect, removeCovered: strs(opts.removeCovered), keepCovered: strs(opts.keepCovered), report: t.update,
    }), { instanceId: id, kind: 'update', icon: 'pack', heavy: true });
    packInfoCache.clear();
    // One after the other: both write Home's cache.
    (async () => {
      await packlink.checkUpdate(id).then((u) => home.recordPack(id, u)).catch(() => {});
      const now = await instances.get(id);
      await home.recordPack2(id, await secondpack.checkUpdate(id), now.pack2?.projectId);
    })().catch(() => {});
    return { ...r, usedDownload: zips.used.join(', ') || null, blockedSession: startBlockedSession(id, r.blocked) };
  });
  handle('pack2:unlink', async (id) => {
    if (running.has(id)) throw new Error('Close the game first.');
    home.recordPack2(id, null).catch(() => {});
    await secondpack.unlink(id);
    return withState(await instances.get(id));
  });

  // --- export / import
  handle('export:entries', async (id) => exportableEntries(instances.gameDir(id)));
  handle('export:run', async (id, format, opts) => {
    const inst = await instances.get(id);
    const ext = format === 'mrpack' ? 'mrpack' : 'zip';
    const r = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath('documents'), `${(opts.name || inst.name).replace(/[\\/:*?"<>|]/g, '_')}-${opts.version || '1.0.0'}.${ext}`),
      filters: [{ name: format === 'mrpack' ? 'Modrinth modpack' : 'CurseForge modpack', extensions: [ext] }],
    });
    if (r.canceled) return null;
    const fn = format === 'mrpack' ? exportMrpack : exportCurseForge;
    const res = await ctx.tasks.run(`Exporting ${inst.name}`, () => fn({ instances, sources }, id, r.filePath, opts), { instanceId: id });
    shell.showItemInFolder(r.filePath);
    return res;
  });
  /** A small data: URL for the import window, so it never needs file access. https pictures are passed through. */
  function iconPreview(info) {
    try {
      if (info.iconPath) {
        let img = nativeImage.createFromPath(info.iconPath);
        if (!img.isEmpty()) {
          const { width, height } = img.getSize();
          if (width > 64 || height > 64) img = img.resize(width >= height ? { width: 64 } : { height: 64 });
          return img.toDataURL();
        }
        // Formats Electron can't decode itself (e.g. WebP): send the bytes as they are if they're small.
        const st = fs.statSync(info.iconPath);
        if (st.size <= 64 * 1024) {
          const buf = fs.readFileSync(info.iconPath);
          const type = sniffImage(buf);
          if (type) return `data:${type.mime};base64,${buf.toString('base64')}`;
        }
      }
      if (typeof info.iconUrl === 'string' && /^https:\/\//.test(info.iconUrl)) return info.iconUrl;
    } catch { /* no preview: the window shows a letter instead */ }
    return null;
  }
  const withPreview = (info) => ({ ...info, preview: iconPreview(info) });
  handle('import:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Pick an instance folder from another launcher' });
    if (r.canceled) return null;
    return withPreview(await detectInstance(r.filePaths[0]));
  });
  handle('import:scan', async () => {
    let knownVersions = null;
    try { knownVersions = new Set((await listGameVersions(ctx, { snapshots: true })).map((v) => v.id.toLowerCase())); } catch { /* offline: fall back to pattern checks */ }
    const [{ instances: found, notes }, mine] = await Promise.all([scanLaunchers({ knownVersions }), instances.list()]);
    const imported = new Set(mine.map((i) => i.importedFrom).filter(Boolean).map((p) => path.resolve(p)));
    // Instances imported before Junction recorded the source folder: match on name + version.
    const byName = new Set(mine.map((i) => `${i.name.toLowerCase()}|${i.mcVersion}`));
    return {
      notes,
      instances: found.map((f) => ({
        ...withPreview(f),
        alreadyImported: imported.has(path.resolve(f.folder)) || byName.has(`${String(f.name).toLowerCase()}|${f.mcVersion}`),
      })),
    };
  });
  handle('import:detect', async (folder) => withPreview(await detectInstance(folder)));
  handle('import:run', async (info, choices) => ctx.tasks.run(`Importing ${choices.name || info.name}`, (t) => importInstance({ instances, content }, info, choices, t.update), { kind: 'import', icon: 'instance', heavy: true, createsInstance: true }));

  // --- copy worlds and settings from another instance (the source is only ever read)
  // source: { instanceId } for one of Junction's instances, or { folder } for one found in another launcher.
  const copySource = async (targetId, source = {}) => {
    let dir;
    if (source.instanceId) {
      if (String(source.instanceId) === String(targetId)) throw new Error('That is the same instance. Pick a different one to copy from.');
      if (running.has(source.instanceId)) throw new Error('Close the game for the instance you are copying from first.');
      await instances.get(source.instanceId);
      dir = instances.gameDir(source.instanceId);
    } else if (typeof source.folder === 'string' && source.folder) {
      dir = (await detectInstance(source.folder, { quick: true, skipModScan: true })).gameDir;
    } else throw new Error('Pick an instance to copy from.');
    if (path.resolve(dir) === path.resolve(instances.gameDir(targetId))) throw new Error('That is the same instance. Pick a different one to copy from.');
    return dir;
  };
  handle('copy:inspect', async (targetId, source) => {
    const inst = await instances.get(targetId);
    const found = await inspectSource(await copySource(targetId, source));
    return { ...found, worlds: found.worlds.map((w) => ({ ...w, status: compareWorld(w.version, inst.mcVersion) })), targetVersion: inst.mcVersion };
  });
  handle('copy:plan', async (targetId, source, choices) => {
    const inst = await instances.get(targetId);
    const { entries, ...plan } = await planCopy({ sourceDir: await copySource(targetId, source), targetDir: instances.gameDir(targetId), targetMc: inst.mcVersion, choices: choices || {} });
    return { ...plan, count: entries.length, targetVersion: inst.mcVersion };
  });
  handle('copy:run', async (targetId, source, choices, confirmed) => {
    if (running.has(targetId)) throw new Error('Close the game before copying worlds into it.');
    const inst = await instances.get(targetId);
    const sourceDir = await copySource(targetId, source);
    return ctx.tasks.run(`Copying worlds and settings into ${inst.name}`, (t) => copyFrom({
      ctx, sourceDir, targetDir: instances.gameDir(targetId), backupRoot: path.join(instances.instDir(targetId), 'backups'),
      targetMc: inst.mcVersion, choices: choices || {}, confirmed: confirmed === true, report: t.update,
    }), { instanceId: targetId, kind: 'other', icon: 'instance', heavy: true });
  });

  // --- worlds (the Worlds tab): level.dat is only read, and nothing touches a world while the game runs
  const closedFirst = (id, what) => { if (running.has(id)) throw new Error(`Close the game first: ${what} only while the game is closed.`); };
  // The pre-launch check's cached jar reads, so a big mods folder isn't read again for every world.
  const worldJars = async (inst) => (inst.loader?.type && inst.loader.type !== 'vanilla' ? depfix.scan(inst.id) : undefined);
  handle('worlds:list', async (id) => {
    const inst = await instances.get(id);
    return listWorlds(instances.gameDir(id), inst, { enabledFiles: () => worldJars(inst) }); // read only if a world needs it
  });
  // A world with the names of mods that aren't installed looked up on Modrinth (cached; never more than a few seconds).
  const worldWithNames = async (inst, folder) => {
    const w = await worldDetails(instances.gameDir(inst.id), folder, inst, { enabledFiles: await worldJars(inst) });
    const ids = w.mods.list.filter((m) => m.status !== 'installed').map((m) => m.modId);
    let names = new Map();
    if (ids.length) {
      const slow = new Promise((r) => { setTimeout(() => r(new Map()), 6000).unref?.(); });
      names = await Promise.race([lookupModNames(ctx, sources.modrinth, ids).catch(() => new Map()), slow]);
    }
    const mods = withModrinth(w.mods, names);
    return { ...w, mods, install: installPlan(w, inst.mcVersion, mods) };
  };
  handle('worlds:details', async (id, folder) => {
    const inst = await instances.get(id);
    return { ...(await worldWithNames(inst, folder)), running: running.has(id) };
  });
  handle('worlds:installMissing', async (id, folder) => {
    closedFirst(id, 'mods can be installed');
    const inst = await instances.get(id);
    const w = await worldWithNames(inst, folder);
    if (!w.install.show) throw new Error(w.install.why || 'There are no missing mods Junction can install.');
    const todo = w.mods.list.filter((m) => m.status === 'missing' && m.modrinth?.projectId);
    return ctx.tasks.run(`Installing ${todo.length} missing mod${todo.length === 1 ? '' : 's'} for "${w.name}"`, async (t) => {
      const installed = []; const failed = [];
      for (const [i, m] of todo.entries()) {
        t.update(i / todo.length, m.name || m.modId);
        try {
          await content.installProject(id, { source: 'modrinth', id: m.modrinth.projectId }, 'mod', {});
          installed.push(m.name || m.modId);
        } catch (e) { failed.push({ title: m.name || m.modId, why: e instanceof HttpError ? describeError(e) : String(e?.message || e) }); }
      }
      t.update(1, 'Done');
      return { installed, failed, notFound: w.install.notFound };
    }, { instanceId: id, kind: 'mod', icon: 'mod' });
  });
  handle('worlds:setPack', async (id, folder, name, on) => {
    closedFirst(id, 'data packs can be turned on or off');
    return setDataPack(instances.gameDir(id), folder, name, on === true);
  });
  handle('worlds:openFolder', async (id, folder) => shell.openPath(worldDirOf(instances.gameDir(id), folder)));
  handle('worlds:backup', async (id, folder) => {
    closedFirst(id, 'worlds can be backed up');
    const inst = await instances.get(id);
    const backupRoot = path.join(instances.instDir(id), 'backups', 'worlds');
    return ctx.tasks.run(`Backing up "${folder}" (${inst.name})`, (t) => backupWorld(ctx, instances.gameDir(id), folder, backupRoot, {
      report: t.update, onCancel: t.onCancel,
    }), { instanceId: id, kind: 'other', icon: 'instance' });
  });
  handle('worlds:showBackup', async (id, fileName) => {
    const dir = path.join(instances.instDir(id), 'backups', 'worlds');
    const p = fileName ? safeJoin(dir, path.basename(String(fileName))) : null;
    if (p && fs.existsSync(p)) shell.showItemInFolder(p);
    else { fs.mkdirSync(dir, { recursive: true }); await shell.openPath(dir); }
  });

  // --- screenshots: the page names an instance and a file, core/screenshots.js checks where that really is
  handle('shots:list', async () => screenshots.list());
  handle('shots:copy', async (id, file) => screenshots.copy(id, file));
  handle('shots:show', async (id, file) => screenshots.reveal(id, file));
  handle('shots:delete', async (id, file) => screenshots.trash(id, file));

  // --- instance templates (the recipe of an instance: project IDs, no jar files)
  // Mods that can't start together (library versions, missing mods, clashes, code that uses what isn't there): the check
  // before launch, the review and the fix.
  const strings = (list) => (Array.isArray(list) ? list : []).map(String);
  handle('deps:check', async (id) => {
    const r = await depfix.check(id);
    const last = (await packlink.history(id))[0];
    return { ...r, undo: last?.action === 'fix' ? last.stamp : null };
  });
  handle('deps:plan', async (id) => {
    const inst = await instances.get(id);
    return ctx.tasks.run(`Working out a fix for ${inst.name}`, (t) => depfix.plan(id, { report: t.update }), { instanceId: id, kind: 'other', icon: 'mod' });
  });
  handle('deps:misfits', async (id) => depfix.misfits(id)); // jars made for another loader (the Mods list flags them)
  handle('deps:accept', async (id, keys) => depfix.accept(id, strings(keys)));
  handle('deps:forget', async (id, keys) => depfix.forget(id, Array.isArray(keys) ? strings(keys) : null));
  handle('deps:leave', async (id, token, leave) => depfix.leave(id, { token: String(token), leave: strings(leave) }));
  handle('deps:apply', async (id, token, off = [], use = [], leave = []) => {
    if (running.has(id)) throw new Error('Close the game first.');
    const inst = await instances.get(id);
    const r = await ctx.tasks.run(`Fixing the mods of ${inst.name}`, (t) => depfix.apply(id, { token: String(token), off: strings(off), use: strings(use), leave: strings(leave), report: t.update }), { instanceId: id, kind: 'update', icon: 'mod', heavy: true });
    return { ...r, blockedSession: startBlockedSession(id, r.blocked) };
  });
  handle('template:list', async () => templates.list());
  handle('template:save', async (instId, opts) => templates.save(instId, opts || {}));
  // "New template…" in the New instance window: a modpack's mod list is read first (nothing saved, so Back still means nothing happened),
  // then saved like a hand-picked list.
  handle('template:readPack', async (ref) => {
    const r = cleanRef(ref);
    if (!['modrinth', 'curseforge'].includes(r.source)) throw new Error('That pack is not from Modrinth or CurseForge.');
    const zip = await manualPack(r);
    if (zip.ask) return zip.ask;
    const recipe = await ctx.tasks.run(`Reading the mod list of ${r.name || 'the modpack'}`, () => templates.packRecipe(r, packlink), { kind: 'other', icon: 'pack' });
    return { recipe, usedDownload: zip.used };
  });
  handle('template:checkMods', async (mods, target) => templates.checkMods(Array.isArray(mods) ? mods : [], target || {}));
  handle('template:saveList', async (recipe, opts) => templates.saveList(recipe || {}, opts || {}));
  handle('template:rename', async (id, name) => templates.rename(id, name));
  handle('template:delete', async (id) => templates.remove(id));
  handle('template:plan', async (id, target) => templates.plan(id, target || {})); // target: { mcVersion, loader } for a new instance, or { instanceId } for an existing one
  // "Modpack + template": a template from a pack for another loader or Minecraft version is refused before the pack is downloaded.
  handle('template:packClash', async (id, ref) => {
    const l = await modpacks.listing({ source: ref?.source, projectId: ref?.projectId, versionId: ref?.versionId || null }).catch(() => null);
    return l ? templates.clash(id, l.name || ref.title, l.made) : null;
  });
  handle('template:apply', async (instId, chosen, opts = {}) => {
    const inst = await instances.get(instId);
    const r = await ctx.tasks.run(`Adding template to ${inst.name}`, (t) => templates.apply(instId, chosen, { confirmed: opts.confirmed === true, templateId: opts.templateId || null, copyFiles: opts.copyFiles === true, report: t.update }), { instanceId: instId, kind: 'mod', icon: 'mod', heavy: true });
    return { ...r, blockedSession: startBlockedSession(instId, r.blocked) };
  });

  // --- accounts
  handle('accounts:list', async () => ({
    accounts: accounts.list().map((a) => ({ ...a, iconSrc: a.skinAt || a.type === 'offline' ? `junction-skin://${a.id}/?v=${a.skinAt || 'steve'}` : null })),
    canAddOffline: accounts.canAddOffline(),
  }));
  handle('accounts:beginMs', async () => accounts.beginMicrosoftLogin());
  handle('accounts:completeMs', async (loginId) => accounts.completeMicrosoftLogin(loginId));
  handle('accounts:cancelMs', async (loginId) => accounts.cancelLogin(loginId));
  handle('accounts:addOffline', async (name) => accounts.addOffline(name));
  handle('accounts:setActive', async (id) => {
    await accounts.setActive(id);
    refreshHead(String(id)); // in the background: picks up a skin changed elsewhere; the cached head shows meanwhile
  });
  handle('accounts:remove', async (id) => accounts.remove(id));

  // --- skins (wardrobe + the active Microsoft account's skin and cape)
  handle('skins:list', async () => skins.list());
  handle('skins:profile', async (accountId) => skins.profile(accountId ? String(accountId) : null));
  handle('skins:inspect', async (file) => skins.inspectFile(file));
  handle('skins:add', async (opts) => skins.addFile({ path: opts?.path, name: opts?.name, model: opts?.model }));
  handle('skins:update', async (id, patch) => skins.update(String(id), { name: patch?.name, model: patch?.model }));
  handle('skins:remove', async (kind, id) => skins.remove(kind === 'history' ? 'history' : 'wardrobe', String(id)));
  handle('skins:clearHistory', async () => skins.clearHistory());
  handle('skins:keep', async (id) => skins.keepFromHistory(String(id)));
  handle('skins:importPlayer', async (name) => skins.importPlayer(name));
  handle('skins:apply', async (opts) => {
    const out = await skins.apply({ kind: opts?.kind === 'history' ? 'history' : 'wardrobe', id: String(opts?.id), accountId: opts?.accountId ? String(opts.accountId) : null, model: opts?.model });
    send('accounts:changed');
    return out;
  });
  handle('skins:reset', async (accountId) => {
    const out = await skins.resetSkin(accountId ? String(accountId) : null);
    send('accounts:changed');
    return out;
  });
  handle('skins:cape', async (accountId, capeId) => skins.setCape(accountId ? String(accountId) : null, capeId === null || capeId === undefined ? null : String(capeId)));

  // --- blocked downloads helper
  handle('blocked:status', async (sid) => blockedSessions.get(sid)?.status() || null);
  handle('blocked:pickFiles', async (sid) => {
    const w = blockedSessions.get(sid);
    if (!w) return null;
    const zipOnly = w.items.every((i) => /\.zip$/i.test(i.fileName));
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], defaultPath: app.getPath('downloads'), ...(zipOnly ? { filters: [{ name: 'Zip files', extensions: ['zip'] }] } : {}) });
    if (r.canceled) return { status: w.status(), message: null };
    const status = await w.offer(r.filePaths);
    return { status, message: w.message };
  });
  handle('blocked:cancel', async (sid) => { blockedSessions.get(sid)?.stop(); blockedSessions.delete(sid); });

  // --- shell
  handle('shell:open', async (url) => { if (isHttpUrl(url)) await shell.openExternal(url); });
  handle('shell:openPath', async (p) => shell.openPath(p));
  handle('shell:openData', async () => shell.openPath(ctx.root));
  handle('shell:openLogs', async () => { const p = path.join(ctx.root, 'logs'); fs.mkdirSync(p, { recursive: true }); return shell.openPath(p); });

  // --- Settings: memory, Java, storage, about
  handle('inst:modCounts', async () => instances.modCounts());
  handle('inst:addedCounts', async () => instances.addedCounts());
  handle('java:runtimes', async () => runtimeRows(ctx, instances));
  handle('java:find', async () => findJavas());
  handle('java:test', async (file) => testJava(String(file || '')));
  const javaTask = (major, repair) => ctx.tasks.run(`${repair ? 'Repairing' : 'Downloading'} Java ${Number(major)}`,
    (t) => downloadRuntime(ctx, major, t.update, { repair }).then(() => true), { kind: 'java', icon: 'pack', heavy: true });
  handle('java:download', async (major) => javaTask(major, false));
  handle('java:repair', async (major) => javaTask(major, true));
  handle('java:remove', async (major) => removeRuntime(ctx, instances, major, { running: [...running.keys()] }));
  handle('storage:cache', async () => cacheInfo(ctx));
  handle('storage:clearCache', async () => clearCache(ctx));
  handle('licenses:list', async () => readLicenses(app.getAppPath()));
  handle('app:copyDebugInfo', async () => {
    const text = buildDebugInfo({
      version: VERSION, settings: ctx.settings.publicView(), electron: process.versions.electron, node: process.versions.node,
      javas: await findJavas().catch(() => []), runtimes: await runtimeRows(ctx, instances).catch(() => []), instanceCount: (await instances.list()).length,
    });
    clipboard.writeText(text);
    return text;
  });
  handle('dialog:pickJava', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], title: 'Pick java / javaw executable' });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('app:pendingFiles', async () => { const f = pendingOpenFiles; pendingOpenFiles = []; return f; });
}

function packFilesFromArgv(argv) {
  return argv.filter((a) => /\.(mrpack)$/i.test(a) && fs.existsSync(a));
}

let selfUpdates = null;
/**
 * Self-update, installed (NSIS) build only: dev builds, the zip and the MSI never load electron-updater and never make a request.
 * The feed is GitHub's public release list (see "publish" in package.json); autoDownload and autoInstallOnAppQuit stay off, see core/updates.js.
 */
function initSelfUpdate() {
  let support = selfUpdateSupport({ platform: process.platform, packaged: app.isPackaged, devBuild: isDevBuild(), exePath: app.getPath('exe'), productName: 'Junction' });
  if (process.env.JUNCTION_FETCH_MOCK) support = { ok: false, reason: 'dev' }; // screenshot and test runs use a fake network: never ask GitHub
  let updater = null;
  if (support.ok) {
    try { updater = require('electron-updater').autoUpdater; updater.logger = null; } catch { support = { ok: false, reason: 'dev' }; }
  }
  selfUpdates = new UpdateManager({ version: VERSION, updater, support, recordFile: path.join(ctx.root, INSTALL_RECORD), autoCheck: () => ctx.settings.get('checkForUpdates') !== false });
  selfUpdates.on('state', (st) => send('updates:state', st));
  selfUpdates.start();
}

/** npm start, or a folder made by deploy:dev (it has a dev-build.txt next to the exe). dist:win builds never have one. */
function isDevBuild() {
  if (!app.isPackaged) return true;
  try { return fs.existsSync(path.join(path.dirname(app.getPath('exe')), 'dev-build.txt')); } catch { return false; }
}

/**
 * Dev build only: Windows shows notifications only for an app ID that a Start menu shortcut carries. The release's installer makes
 * that shortcut; for Junction Dev this keeps "Junction Dev" in the Start menu pointing at this exe.
 */
function ensureDevStartMenuShortcut() {
  const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${IDENTITY.name}.lnk`);
  const exe = app.getPath('exe');
  try {
    const cur = fs.existsSync(lnk) ? shell.readShortcutLink(lnk) : null;
    if (cur && cur.target === exe && cur.appUserModelId === IDENTITY.appUserModelId) return;
    shell.writeShortcutLink(lnk, cur ? 'replace' : 'create', { target: exe, cwd: path.dirname(exe), appUserModelId: IDENTITY.appUserModelId, description: 'Junction Dev (built from source)', icon: exe, iconIndex: 0 });
  } catch (e) { console.error(`Start menu shortcut: ${e.message}`); }
}

/** Windows 11 22H2 or newer: the only place the window material (Mica) exists. */
function canTranslucent() { return process.platform === 'win32' && Number(os.release().split('.')[2]) >= 22621; }

function applyWindowLook({ translucent, light, bg }) {
  nativeTheme.themeSource = light ? 'light' : 'dark';
  if (!win || win.isDestroyed()) return;
  const on = translucent && canTranslucent();
  try { win.setBackgroundMaterial?.(on ? 'mica' : 'none'); } catch { /* an older Windows: nothing to do */ }
  win.setBackgroundColor(on ? '#00000000' : (/^#[0-9a-f]{6}$/i.test(bg) ? bg : '#111317'));
}

function createWindow() {
  const look = normalizeAppearance(ctx.settings.get('appearance'));
  const see = look.translucent && canTranslucent();
  nativeTheme.themeSource = Themes.resolve(look).light ? 'light' : 'dark';
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: see ? '#00000000' : windowBackground(look),
    ...(see ? { backgroundMaterial: 'mica' } : {}),
    title: IDENTITY.name,
    icon: APP_ICON,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (IDENTITY.dev) win.on('page-title-updated', (e) => e.preventDefault()); // the page says "Junction"; keep "Junction Dev"
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) { e.preventDefault(); if (isHttpUrl(url)) shell.openExternal(url); }
  });
  // Errors and unhandled promise rejections from the page end up in <data>/logs/window-errors.log.
  win.webContents.on('console-message', (e, lvl, msg, line, src) => {
    const d = e && typeof e === 'object' && 'message' in e ? e : { level: lvl, message: msg, lineNumber: line, sourceId: src };
    if (d.level !== 'error' && d.level !== 3) return;
    errorLog?.write('window', d.message, `${path.basename(String(d.sourceId || ''))}:${d.lineNumber || 0}`);
  });
  win.webContents.on('render-process-gone', (_e, det) => errorLog?.write('crash', `The window process ended: ${det.reason}`));
  win.webContents.on('did-fail-load', (_e, code, desc, url) => errorLog?.write('load', `Could not load ${url}: ${desc} (${code})`));
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (process.env.JUNCTION_SCREENSHOT) {
    // Used by the automated UI smoke test.
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const size = /^(\d+)x(\d+)$/.exec(process.env.JUNCTION_SCREENSHOT_SIZE || '');
        if (size) { win.setMinimumSize(100, 100); win.setContentSize(Number(size[1]), Number(size[2])); await new Promise((r) => setTimeout(r, 600)); }
        if (process.env.JUNCTION_SCREENSHOT_JS) {
          await win.webContents.executeJavaScript(process.env.JUNCTION_SCREENSHOT_JS).catch((e) => console.error(e));
          await new Promise((r) => setTimeout(r, Number(process.env.JUNCTION_SCREENSHOT_WAIT || 1500)));
        }
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.JUNCTION_SCREENSHOT, img.toPNG());
        app.quit();
      }, Number(process.env.JUNCTION_SCREENSHOT_DELAY || 2500));
    });
  }
}

app.on('second-instance', (_e, argv) => {
  const files = packFilesFromArgv(argv);
  if (files.length) { pendingOpenFiles.push(...files); send('app:openFiles', files); }
  if (!win || win.isDestroyed()) { if (ctx) createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

app.on('open-file', (e, file) => {
  e.preventDefault();
  pendingOpenFiles.push(file);
  send('app:openFiles', [file]);
});

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId(IDENTITY.appUserModelId); // needed for Windows notifications; the dev build's own keeps the taskbar apart
  Menu.setApplicationMenu(null);
  // One Junction per data folder: the release and the dev build share it, so the second one says so and doesn't start.
  const lock = await acquireDataLock(dataRoot(), { name: IDENTITY.name }).catch((e) => { console.error(`Data folder lock: ${e.message}`); return { ok: true }; });
  let holder = lock.ok ? null : (lock.holder || { name: 'Junction' });
  if (!holder && DEV_DATA && profileInUse(RELEASE_PROFILE)) holder = { name: 'Junction' }; // a release from before this lock existed
  if (holder) {
    dialog.showMessageBoxSync({ type: 'info', title: IDENTITY.name, message: alreadyOpenMessage(holder), detail: 'Junction and Junction Dev use the same instances, accounts and settings, so only one of them can be open at a time.', buttons: ['OK'], noLink: true });
    app.quit();
    return;
  }
  if (DEV_DATA && process.platform === 'win32') ensureDevStartMenuShortcut();
  encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable().catch(() => false);
  // Dev hook for automated UI screenshots: swap in a fake network.
  const fetchImpl = process.env.JUNCTION_FETCH_MOCK ? require(process.env.JUNCTION_FETCH_MOCK) : undefined;
  ctx = await createContext(dataRoot(), { crypto: osCrypto, fetchImpl, builtins: loadBuildConfig({ appRoot: app.getAppPath() }) });
  errorLog = new ErrorLog(ctx.root, { secrets: () => ctx.settings.secretValues() });
  memLog = new ErrorLog(ctx.root, { name: 'memory.log', secrets: () => ctx.settings.secretValues() }); // memory measuring: what was measured, or why not
  accounts = await new Accounts(ctx).load();
  skins = new Skins(ctx, accounts);
  instances = new Instances(ctx);
  instIcons = new InstanceIcons(ctx, instances);
  screenshots = new Screenshots(ctx, instances, shotTools);
  await instIcons.refreshArt().catch(() => 0); // symbol icons made with older drawings are drawn again (quick: once per drawing update)
  sources = createSources(ctx);
  content = new ContentManager(ctx, instances, sources);
  templates = new Templates(ctx, instances, content);
  modpacks = new Modpacks(ctx, instances, content, sources);
  packlink = new PackLink(ctx, instances, content, modpacks, sources);
  secondpack = new SecondPack(ctx, instances, content, modpacks, sources, packlink, templates);
  depfix = new DepFix(ctx, instances, content, sources, packlink);
  home = new Home(ctx, instances, content, sources, packlink, secondpack);
  // One-time catch-up for older "modpack + template" instances; runs again harmlessly (instances that have a template are skipped). Names only in the log.
  templates.backfillInstances().then((done) => { if (done.length) console.log(`Template backfill: ${done.length} instance(s): ${done.map((d) => `${d.instance} -> ${d.template}`).join('; ')}`); }).catch(() => {});
  news = new News(ctx);
  ctx.tasks.on('update', (t) => {
    send('task:update', t);
    const note = notificationFor(t, ctx.settings, Boolean(win && !win.isDestroyed() && win.isFocused()));
    if (note && Notification.isSupported()) {
      const n = new Notification({ ...note, icon: APP_ICON });
      n.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });
      n.show();
    }
  });
  ctx.tasks.on('history', (list) => send('task:history', list));
  protocol.handle('junction-icon', async (req) => {
    const { hostname: id, pathname } = new URL(req.url);
    if (id === 'screenshots' && pathname.length > 1) return screenshotResponse(pathname); // an instance called "screenshots" has its icon at "/"
    const file = /^[a-z0-9-]+$/.test(id) ? await instances.iconFile(id) : null;
    if (!file) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  protocol.handle('junction-bg', async () => {
    const f = ctx.settings.get('appearance')?.backgroundFile;
    if (!f || !BG_FILE.test(f)) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(path.join(bgDir(), f)).toString());
  });
  protocol.handle('junction-skin', async (req) => {
    const id = new URL(req.url).hostname;
    const png = /^[a-z0-9-]+$/.test(id) ? accountHead(id) : null;
    return png ? new Response(png, { headers: { 'content-type': 'image/png' } }) : new Response('not found', { status: 404 });
  });
  accounts.fetchMissingSkins().then(() => send('accounts:changed')).catch(() => {});
  if (accounts.data.active) refreshHead(accounts.data.active); // every start: asks Mojang for the active account's skin
  pendingOpenFiles.push(...packFilesFromArgv(process.argv));
  registerIpc();
  initSelfUpdate();
  createWindow();
});

app.on('window-all-closed', () => {
  // Keep running if a game is open so its log and playtime are still tracked.
  if (running.size === 0) app.quit();
});

app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
