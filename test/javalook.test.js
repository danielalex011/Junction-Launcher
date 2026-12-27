'use strict';
// Play only looks for a newer Java: when the one it needs is installed, a slow or silent Mojang doesn't hold the game up.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeCtx } = require('./helpers');
const { ensureRuntime, javaExecutable, platformKey } = require('../src/core/minecraft/java');

const NAME = 'java-runtime-delta';
const never = () => new Promise(() => {});
const index = (sha1) => ({ [platformKey()]: { [NAME]: [{ manifest: { url: 'https://m/manifest.json', sha1 }, version: { name: '21' } }] } });

async function setup({ installed = true, answer }) {
  const ctx = await makeCtx();
  const asked = [];
  ctx.http.json = (url, opts) => { asked.push([url, opts?.retries]); return answer(url); };
  const dir = path.join(ctx.paths.runtimes, NAME);
  const exe = javaExecutable(dir);
  if (installed) {
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, 'java');
    fs.writeFileSync(path.join(dir, '.junction-runtime.json'), JSON.stringify({ component: NAME, manifestSha1: 'old' }));
  }
  return { ctx, exe, asked };
}

test('installed Java: used within the time limit when Mojang never answers, for the list and for a newer build', async () => {
  for (const answer of [never, async (url) => (url.includes('manifest') ? never() : index('new'))]) {
    const { ctx, exe } = await setup({ answer });
    const t = Date.now();
    assert.equal(await ensureRuntime(ctx, NAME, undefined, { lookMs: 60 }), exe);
    assert.ok(Date.now() - t < 2000);
  }
});

test('installed Java: used at once when offline or up to date, with a single try; a newer build is still installed', async () => {
  const offline = await setup({ answer: async () => { throw new Error('offline'); } });
  assert.equal(await ensureRuntime(offline.ctx, NAME), offline.exe);
  assert.deepEqual(offline.asked.map((a) => a[1]), [0]);
  const same = await setup({ answer: async () => index('old') });
  assert.equal(await ensureRuntime(same.ctx, NAME), same.exe);
  assert.equal(same.asked.length, 1);
  const newer = await setup({ answer: async (url) => (url.includes('manifest') ? { files: {} } : index('new')) });
  await ensureRuntime(newer.ctx, NAME);
  assert.equal(JSON.parse(fs.readFileSync(path.join(newer.ctx.paths.runtimes, NAME, '.junction-runtime.json'))).manifestSha1, 'new');
});

test('Java that is not installed still waits for Mojang and says when it cannot be reached', async () => {
  const { ctx, asked } = await setup({ installed: false, answer: async () => { throw new Error('offline'); } });
  await assert.rejects(ensureRuntime(ctx, NAME, undefined, { lookMs: 1 }), /offline/);
  assert.equal(asked[0][1], undefined, 'with the usual retries');
});
