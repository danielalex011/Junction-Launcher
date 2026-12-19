'use strict';
// Draws Junction's app icons as pixel art (32 x 32 pixels, in the style of the instance symbols: a 1px dark outline,
// light from the top left, flat colours) and writes them at whole-pixel sizes:
//
//   node tools/make-icons.js
//
//   build/icon.png              1024 px  release exe, installer and shortcut (electron-builder)
//   src/renderer/icon.png        256 px  release window and notification icon
//   build/icon-dev.png          1024 px  the same with a yellow DEV badge, for npm run deploy:dev
//   src/renderer/icon-dev.png    256 px  dev window and notification icon
//
// The drawing lives here; edit it and run this again. Pure Node, no Electron.
const fs = require('fs');
const path = require('path');
const { encodePng } = require('../src/core/iconart');

const ROOT = path.resolve(__dirname, '..');
const N = 32;
const C = {
  border: '#2b303b', tile: '#181b22', tileHi: '#20242e', k: '#1b1420',
  g: ['#7ef0a6', '#1fd96e', '#14a352'], o: ['#ff9a6b', '#f06437', '#bf4521'], b: ['#d2dcff', '#8fa6ff', '#6278d8'],
  y: ['#ffe27a', '#ffcc33', '#d9a21a'],
};
const FONT = {
  D: ['1111.', '11.11', '11.11', '11.11', '11.11', '1111.'],
  E: ['1111', '11..', '111.', '11..', '11..', '1111'],
  V: ['11.11', '11.11', '11.11', '11.11', '.111.', '..1..'],
};

/** The 32 x 32 drawing: a colour or null per pixel. Symmetric around x = 15.5. */
function draw({ badge }) {
  const px = Array.from({ length: N }, () => Array(N).fill(null));
  const shape = Array.from({ length: N }, () => Array(N).fill(false)); // the Y and the badge get the outline
  const put = (x, y, hex) => { px[y][x] = hex; shape[y][x] = true; };
  // Tile: stepped corners, a 1px border, a slightly lighter top and left.
  const cut = [3, 1, 1];
  const inTile = (x, y) => {
    if (x < 1 || y < 1 || x > 30 || y > 30) return false;
    const r = Math.min(y - 1, 30 - y), c = Math.min(x - 1, 30 - x);
    return !(r < cut.length && c < cut[r]);
  };
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (inTile(x, y)) {
    const edge = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => !inTile(x + dx, y + dy));
    px[y][x] = edge ? C.border : y <= 3 || x <= 2 ? C.tileHi : C.tile;
  }
  // Arms: 4 px bands, lit on the left, shaded on the right.
  for (let t = 0; t <= 7; t++) {
    const y = 5 + t;
    [C.g[0], C.g[1], C.g[1], C.g[2]].forEach((hex, i) => put(5 + t + i, y, hex));
    [C.o[0], C.o[1], C.o[1], C.o[2]].forEach((hex, i) => put(23 - t + i, y, hex));
  }
  // Stem: short above the badge, down to the bottom without it.
  const stemEnd = badge ? 19 : 26;
  for (let y = 17; y <= stemEnd; y++) [C.b[0], C.b[1], C.b[1], C.b[2]].forEach((hex, i) => put(14 + i, y, y === stemEnd && !badge ? (i === 0 ? C.b[1] : C.b[2]) : hex));
  // Node: a round blob where the arms meet.
  for (let y = 10; y <= 19; y++) for (let x = 10; x <= 21; x++) {
    const d = Math.hypot(x - 15.5, y - 15);
    if (d > 3.7) continue;
    const lit = d < 3 && x <= 14 && y <= 13;
    const dark = d > 2.6 && (x > 15.5 || y > 16);
    put(x, y, lit ? C.b[0] : dark ? C.b[2] : C.b[1]);
  }
  if (badge) {
    const X0 = 5, X1 = 26, Y0 = 21, Y1 = 28;
    for (let y = Y0; y <= Y1; y++) for (let x = X0; x <= X1; x++) {
      if ((y === Y0 || y === Y1) && (x === X0 || x === X1)) continue;
      put(x, y, y === Y0 || x === X0 ? C.y[0] : y === Y1 || x === X1 ? C.y[2] : C.y[1]);
    }
    let lx = 8;
    for (const ch of 'DEV') {
      FONT[ch].forEach((row, ry) => [...row].forEach((on, rx) => { if (on === '1') put(lx + rx, 22 + ry, C.k); }));
      lx += FONT[ch][0].length + 2;
    }
  }
  const solid = (x, y) => x >= 0 && y >= 0 && x < N && y < N && shape[y][x];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    if (!shape[y][x] && px[y][x] && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => solid(x + dx, y + dy))) px[y][x] = C.k;
  }
  return px;
}

/** The drawing as a PNG, scale pixels per drawing pixel. */
function toPng(px, scale) {
  const size = N * scale, rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const hex = px[Math.floor(y / scale)][Math.floor(x / scale)];
    if (!hex) continue;
    const o = (y * size + x) * 4;
    for (let c = 0; c < 3; c++) rgba[o + c] = parseInt(hex.slice(1 + c * 2, 3 + c * 2), 16);
    rgba[o + 3] = 255;
  }
  return encodePng(size, size, rgba);
}

if (require.main === module) {
  const jobs = [
    ['build/icon.png', false, 32], ['src/renderer/icon.png', false, 8],
    ['build/icon-dev.png', true, 32], ['src/renderer/icon-dev.png', true, 8],
  ];
  for (const [file, badge, scale] of jobs) {
    fs.writeFileSync(path.join(ROOT, file), toPng(draw({ badge }), scale));
    console.log(`wrote ${file}`);
  }
}

module.exports = { draw, toPng };
