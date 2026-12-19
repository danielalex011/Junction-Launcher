'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { draw, toPng } = require('../tools/make-icons');
const { decodePng } = require('../src/core/png');

test('app icon: a 32 x 32 pixel drawing, the Y symmetric, the DEV badge only on the dev icon', () => {
  const plain = draw({ badge: false });
  const dev = draw({ badge: true });
  for (const px of [plain, dev]) {
    assert.equal(px.length, 32);
    for (const row of px) assert.equal(row.length, 32);
  }
  const shapeOf = (px) => px.map((row) => row.map((hex) => (hex ? '#' : '.')).join(''));
  assert.deepEqual(shapeOf(plain), shapeOf(plain).map((r) => [...r].reverse().join('')), 'same shape on both sides');
  const yellow = (px) => px.flat().filter((hex) => hex === '#ffcc33').length;
  assert.equal(yellow(plain), 0);
  assert.ok(yellow(dev) > 50, 'the dev icon has the badge');
  const img = decodePng(toPng(plain, 8), { maxSide: 4096 });
  assert.equal(img.width, 256);
});

test('app icon: the files in the repo are the ones make-icons.js draws', () => {
  const root = path.join(__dirname, '..');
  const same = (file, badge, scale) => assert.ok(fs.readFileSync(path.join(root, file)).equals(toPng(draw({ badge }), scale)), `${file}: run node tools/make-icons.js`);
  same('build/icon.png', false, 32);
  same('src/renderer/icon.png', false, 8);
  same('build/icon-dev.png', true, 32);
  same('src/renderer/icon-dev.png', true, 8);
});
