'use strict';
// Fast dev deploy (Windows): build the unpacked app once as "Junction Dev", put it in the maintainer's
// dev folder, and refresh the "Junction Dev" shortcut on the desktop (an older "Junction" shortcut that
// points into the dev folder is renamed; one that points at the installed release is left alone).
// The build gets its own name, exe ("Junction Dev.exe") and DEV icon through --config overrides and its own
// output folder (dist/dev), so dist:win and dist/win-unpacked never see any of it.
//
//   npm run deploy:dev
//
// Target folder: JUNCTION_DEV_DIR, or <home>\Documents\Junction-Launcher developer.
// Not part of the app. It never kills a running Junction: it stops and says so.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEV_NAME = 'Junction Dev';
const EXE = `${DEV_NAME}.exe`;
const OLD_EXE = 'Junction.exe'; // dev folders made before 0.2.5
const DIST_UNPACKED = path.join(ROOT, 'dist', 'dev', 'win-unpacked');
// Only for this build; package.json stays as it is (that's what dist:win uses).
const BUILDER_ARGS = ['--win', '--dir', `--config.productName=${DEV_NAME}`, '--config.win.icon=build/icon-dev.png', '--config.directories.output=dist/dev'];
const LOCK = path.join(os.tmpdir(), 'junction-deploy-dev.lock');
const VERSION = require('../package.json').version;

function fail(msg) {
  console.error(`\n${msg}\n`);
  process.exitCode = 1;
  throw Object.assign(new Error(msg), { handled: true });
}

const norm = (p) => path.resolve(p).toLowerCase().replace(/[\\/]+$/, '');
const isInside = (child, parent) => norm(child) === norm(parent) || norm(child).startsWith(norm(parent) + path.sep);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs a PowerShell snippet; values go in through the environment, never into the script text. */
function powershell(script, env = {}) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || `PowerShell exited with ${r.status}`).trim());
  return r.stdout.trim();
}

function jsonList(text) {
  if (!text) return [];
  const v = JSON.parse(text);
  return Array.isArray(v) ? v : [v];
}

function targetDir() {
  return path.resolve(process.env.JUNCTION_DEV_DIR || path.join(os.homedir(), 'Documents', 'Junction-Launcher developer'));
}

/** Refuse folders that are clearly not a place to wipe. */
function checkTargetIsSafe(target) {
  const home = os.homedir();
  const protectedDirs = [path.parse(target).root, home, path.join(home, 'Documents'), path.join(home, 'Desktop'), ROOT, path.dirname(ROOT)];
  if (protectedDirs.some((d) => norm(d) === norm(target))) fail(`Refusing to use ${target} as the dev folder: it is too important to wipe. Set JUNCTION_DEV_DIR to a folder just for the build.`);
  if (isInside(ROOT, target) || isInside(target, ROOT)) fail(`The dev folder can't be inside the project (or contain it): ${target}`);
  if (!fs.existsSync(target)) return;
  const entries = fs.readdirSync(target);
  if (entries.length && !fs.existsSync(path.join(target, EXE)) && !fs.existsSync(path.join(target, OLD_EXE))) {
    fail(`${target} isn't empty and doesn't contain ${EXE}, so it doesn't look like a previous Junction build. I won't wipe it.\nPick an empty folder (JUNCTION_DEV_DIR) or clear it yourself.`);
  }
}

/** Is a Junction from the dev folder (or from dist/dev) running? */
function runningJunction(target) {
  const out = powershell(`Get-CimInstance Win32_Process -Filter "Name='${EXE}' OR Name='${OLD_EXE}'" | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress`);
  return jsonList(out).filter((p) => p.ExecutablePath && (isInside(p.ExecutablePath, target) || isInside(p.ExecutablePath, DIST_UNPACKED)));
}

/** Is an electron-builder for this project already running (from anywhere)? */
function runningBuilds() {
  const out = powershell("Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*electron-builder*' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress");
  const root = ROOT.toLowerCase();
  return jsonList(out).filter((p) => String(p.CommandLine).toLowerCase().includes(root));
}

function acquireLock() {
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'));
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 0); fail(`Another deploy:dev is already running (process ${pid}). Wait for it to finish.`); } catch (e) { if (e.handled) throw e; /* stale lock */ }
    }
  } catch (e) { if (e.handled) throw e; /* no lock yet */ }
  fs.writeFileSync(LOCK, String(process.pid));
}
const releaseLock = () => { try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.rmSync(LOCK, { force: true }); } catch { /* gone already */ } };

/** fs.rm that survives Windows briefly holding files (antivirus, indexer, Explorer). */
async function removeWithRetries(p, attempts = 6) {
  for (let i = 1; i <= attempts; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
      return;
    } catch (e) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(e.code) || i === attempts) {
        fail(`Couldn't delete ${e.path || p} (${e.code || e.message}). Windows has it locked, usually a program with that folder open.\nClose anything using it (Explorer windows, a running Junction) and run npm run deploy:dev again.`);
      }
      console.log(`  ${e.code} on ${path.basename(e.path || p)}, retrying (${i}/${attempts - 1})…`);
      await sleep(2000 * i);
    }
  }
}

function build() {
  let cli;
  try { cli = require.resolve('electron-builder/cli.js', { paths: [ROOT] }); } catch { fail('electron-builder isn\'t installed. Run npm install first.'); }
  return new Promise((resolve, reject) => {
    // One build, directly through node: no shell, no zip, no installer.
    const child = spawn(process.execPath, [cli, ...BUILDER_ARGS], {
      cwd: ROOT, stdio: 'inherit', env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`electron-builder exited with code ${code}`))));
  });
}

/** Desktop shortcut "Junction Dev.lnk". An old "Junction.lnk" is renamed only when it points into the dev folder (the release's stays). */
function refreshShortcut(exe, target) {
  return powershell([
    '$desktop = [Environment]::GetFolderPath("Desktop")',
    '$wsh = New-Object -ComObject WScript.Shell',
    '$old = Join-Path $desktop "Junction.lnk"',
    '$lnk = Join-Path $desktop ($env:JD_NAME + ".lnk")',
    'if (Test-Path -LiteralPath $old) { $t = $wsh.CreateShortcut($old).TargetPath; if ($t -and $t.ToLower().StartsWith($env:JD_DIR.ToLower())) { if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $old } else { Move-Item -LiteralPath $old -Destination $lnk } } }',
    '$s = $wsh.CreateShortcut($lnk)',
    '$s.TargetPath = $env:JD_EXE',
    '$s.WorkingDirectory = Split-Path $env:JD_EXE',
    '$s.IconLocation = "$($env:JD_EXE),0"',
    '$s.Description = "Junction Dev (built from source)"',
    '$s.Save()',
    '$lnk',
  ].join('; '), { JD_EXE: exe, JD_NAME: DEV_NAME, JD_DIR: path.resolve(target) + path.sep });
}

async function main() {
  if (process.platform !== 'win32') fail('deploy:dev is for Windows only.');
  const target = targetDir();
  console.log(`${DEV_NAME} ${VERSION}-dev -> ${target}`);
  checkTargetIsSafe(target);

  const running = runningJunction(target);
  if (running.length) {
    fail(`${DEV_NAME} is running (process ${running.map((p) => p.ProcessId).join(', ')}). Close ${DEV_NAME} first, then run npm run deploy:dev again.\nI never close it for you.`);
  }
  const builds = runningBuilds();
  if (builds.length) {
    fail(`A build is already running (process ${builds.map((p) => p.ProcessId).join(', ')}). Wait for it to finish; starting a second one makes Windows lock the output folder.`);
  }
  acquireLock();

  console.log('\nCleaning dist\\dev\\win-unpacked…');
  await removeWithRetries(DIST_UNPACKED);

  console.log(`\nBuilding ${DEV_NAME} (electron-builder ${BUILDER_ARGS.join(' ')})…\n`);
  await build();
  const builtExe = path.join(DIST_UNPACKED, EXE);
  if (!fs.existsSync(builtExe)) fail(`The build finished but ${builtExe} is missing.`);

  // Re-check: someone may have started Junction while the build ran.
  const again = runningJunction(target);
  if (again.length) fail(`${DEV_NAME} was started while building (process ${again.map((p) => p.ProcessId).join(', ')}). Close it and run npm run deploy:dev again; the new build is ready in dist\\dev\\win-unpacked.`);

  console.log(`\nReplacing the contents of ${target}…`);
  fs.mkdirSync(target, { recursive: true });
  for (const name of fs.readdirSync(target)) await removeWithRetries(path.join(target, name));
  fs.cpSync(DIST_UNPACKED, target, { recursive: true });
  // Marks this folder as a dev build (Settings then shows the Advanced sign-in / CurseForge fields). Written next to the exe, after the copy:
  // dist:win never makes this file. (Don't pass --config.extraMetadata to electron-builder for this: it rewrites package.json on disk.)
  fs.writeFileSync(path.join(target, 'dev-build.txt'), 'This folder is a Junction dev build made by npm run deploy:dev.\n');
  const exe = path.join(target, EXE);
  if (!fs.existsSync(exe)) fail(`Copy finished but ${exe} is missing.`);

  const lnk = refreshShortcut(exe, target);
  console.log(`\nDeployed ${DEV_NAME} ${VERSION}-dev`);
  console.log(`  folder:   ${target}`);
  console.log(`  shortcut: ${lnk}`);
}

module.exports = { BUILDER_ARGS, DEV_NAME, EXE };
if (require.main === module) {
  process.on('exit', releaseLock);
  main().catch((e) => {
    if (!e.handled) { console.error(`\nDeploy failed: ${e.message}\n`); process.exitCode = 1; }
  });
}
