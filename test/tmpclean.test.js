'use strict';
// tools/ui-check.js must not leave junction-uicheck-* folders in the temp folder, and its startup sweep only removes
// old folders with that prefix.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sweepOld, removeFolder, stopChild, DAY } = require('../tools/tmpclean');

const PREFIX = 'junction-uicheck-';
const twoDaysAgo = (p) => { const t = new Date(Date.now() - 2 * DAY); fs.utimesSync(p, t, t); };

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jtest-tmpclean-'));
  const mk = (name, { old = false, file = false } = {}) => {
    const p = path.join(dir, name);
    if (file) fs.writeFileSync(p, 'x');
    else { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'inside.txt'), 'x'); }
    if (old) twoDaysAgo(p);
    return p;
  };
  return { dir, mk, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('sweepOld removes only old folders with the prefix', (t) => {
  const s = scratch(); t.after(s.cleanup);
  s.mk(`${PREFIX}old1`, { old: true });
  s.mk(`${PREFIX}old2`, { old: true });
  s.mk(`${PREFIX}fresh`);                       // a run that may still be going
  s.mk('junction-ud-old', { old: true });        // another tool's folder
  s.mk('my-junction-uicheck-old', { old: true }); // prefix not at the start
  s.mk(`${PREFIX}oldfile`, { old: true, file: true }); // a file, not a folder
  const removed = sweepOld(s.dir, PREFIX).sort();
  assert.deepStrictEqual(removed, [`${PREFIX}old1`, `${PREFIX}old2`]);
  assert.deepStrictEqual(fs.readdirSync(s.dir).sort(), ['junction-ud-old', `${PREFIX}fresh`, `${PREFIX}oldfile`, 'my-junction-uicheck-old']);
});

test('sweepOld refuses an empty prefix and copes with a missing folder', () => {
  assert.throws(() => sweepOld(os.tmpdir(), ''));
  assert.deepStrictEqual(sweepOld(path.join(os.tmpdir(), 'jtest-does-not-exist-' + Date.now()), PREFIX), []);
});

test('removeFolder deletes a folder with files in it', (t) => {
  const s = scratch(); t.after(s.cleanup);
  const p = s.mk(`${PREFIX}x`);
  fs.mkdirSync(path.join(p, 'ud', 'deep'), { recursive: true });
  assert.strictEqual(removeFolder(p), true);
  assert.strictEqual(fs.existsSync(p), false);
});

test('stopChild waits for the process to exit', async () => {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await new Promise((r) => child.once('spawn', r));
  await stopChild(child, 5000);
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'the child has exited');
  await stopChild(child); // already gone: returns at once
  await stopChild(null);
});

test('ui-check deletes its own temp folder when it fails, and sweeps old ones at the start', (t) => {
  const s = scratch(); t.after(s.cleanup);
  s.mk(`${PREFIX}leftover`, { old: true });
  s.mk(`${PREFIX}recent`);
  s.mk('something-else', { old: true });
  // A data folder that doesn't exist makes the copy fail before Electron starts.
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'ui-check.js'), path.join(s.dir, 'no-such-data')], {
    env: { ...process.env, TEMP: s.dir, TMP: s.dir, TMPDIR: s.dir }, encoding: 'utf8', timeout: 30000,
  });
  assert.strictEqual(r.status, 1, r.stderr);
  assert.deepStrictEqual(fs.readdirSync(s.dir).sort(), [`${PREFIX}recent`, 'something-else']);
});

test('ui-check only exits through the cleanup', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'ui-check.js'), 'utf8');
  const exits = src.split(/\r?\n/).filter((l) => /process\.exit\(/.test(l));
  // The usage message (before any folder exists) and finish() itself.
  assert.strictEqual(exits.length, 2, exits.join('\n'));
  assert.ok(exits.some((l) => /Usage/.test(l)));
  assert.ok(!/child\.kill\(/.test(src), 'stop Electron with stopChild() so the folder can be deleted');
  for (const sig of ['SIGINT', 'SIGBREAK']) assert.ok(src.includes(`'${sig}'`), `handles ${sig}`);
});
