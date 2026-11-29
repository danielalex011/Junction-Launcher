'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sha1 } = require('./helpers');
const { BlockedWatcher } = require('../src/core/content/blocked');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'junction-blocked-'));

test('manual downloads: all 14 files are tracked, from the Downloads folder and from "Select files…"', async () => {
  const items = Array.from({ length: 14 }, (_, i) => {
    const body = Buffer.from(`manual mod ${i + 1}`);
    return { title: `Mod ${i + 1}`, fileName: `mod-${i + 1}.jar`, pageUrl: `https://www.curseforge.com/minecraft/mc-mods/m${i + 1}`, sha1: sha1(body), body };
  });
  const accepted = [];
  const content = { acceptManualFile: async (_inst, item, file) => { accepted.push([item.fileName, path.basename(file)]); } };
  const downloads = tmp();
  const picked = tmp();
  const w = new BlockedWatcher(content, 'inst', items.map(({ body, ...i }) => i), downloads);
  assert.equal(w.status().length, 14, 'the dialog gets every file, not a first page');

  // The last ones in the list show up in Downloads (they would be below the fold in the dialog).
  for (const it of items.slice(7)) fs.writeFileSync(path.join(downloads, it.fileName), it.body);
  await w.scan();
  assert.equal(w.status().filter((s) => s.done).length, 7);
  assert.deepEqual(w.status().filter((s) => s.done).map((s) => s.fileName), items.slice(7).map((i) => i.fileName));

  // The rest come in through the file picker, renamed and in reverse order: matched by hash.
  const complete = new Promise((resolve) => w.on('complete', resolve));
  const files = items.slice(0, 7).reverse().map((it, n) => { const f = path.join(picked, `renamed-${n}.jar`); fs.writeFileSync(f, it.body); return f; });
  const st = await w.offer(files);
  await complete;
  assert.equal(st.length, 14);
  assert.ok(st.every((s) => s.done), 'all 14 added');
  assert.equal(accepted.length, 14);
  w.stop();
});

test('manual downloads dialog: the list scrolls inside the window and shows how many are added', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/styles.css'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '../src/renderer/dialogs.js'), 'utf8');
  assert.match(css, /\.modal \.m-body > \.list\.blocked-list \{[^}]*overflow-y: auto/);
  assert.match(css, /\.modal \.m-body > \.list \{ flex-shrink: 0; \}/, 'lists in dialogs never get squashed and cut off');
  assert.match(js, /class: 'list blocked-list'/);
  assert.match(js, /`\$\{added\} of \$\{status\.length\} added/);
});
