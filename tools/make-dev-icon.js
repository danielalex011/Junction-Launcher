'use strict';
// Makes the dev build's icons: the normal icon with a yellow "DEV" badge.
//
//   npx electron tools/make-dev-icon.js
//
// Writes build/icon-dev.png (exe, shortcut and taskbar icon of npm run deploy:dev) and src/renderer/icon-dev.png
// (window and notification icon). Run it again only when build/icon.png or src/renderer/icon.png changes.
// Release builds (npm run dist:win) never use these files.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const JOBS = [
  { from: path.join(ROOT, 'build', 'icon.png'), to: path.join(ROOT, 'build', 'icon-dev.png') },
  { from: path.join(ROOT, 'src', 'renderer', 'icon.png'), to: path.join(ROOT, 'src', 'renderer', 'icon-dev.png') },
];

// Runs in a hidden page: draws the icon, then a badge wide enough to read at 16 px.
const DRAW = `async (src) => {
  const img = new Image(); img.src = src; await img.decode();
  const s = img.naturalWidth; const c = document.createElement('canvas'); c.width = s; c.height = img.naturalHeight;
  const g = c.getContext('2d'); g.drawImage(img, 0, 0);
  const w = s * 0.78, hgt = s * 0.36, x = s - w - s * 0.02, y = c.height - hgt - s * 0.02, r = hgt * 0.28;
  g.beginPath(); g.roundRect(x, y, w, hgt, r); g.fillStyle = '#ffcc33'; g.fill();
  g.lineWidth = s * 0.025; g.strokeStyle = '#15181f'; g.stroke();
  g.fillStyle = '#15181f'; g.font = '900 ' + Math.round(hgt * 0.78) + 'px "Segoe UI", Arial, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('DEV', x + w / 2, y + hgt * 0.54, w * 0.88);
  return c.toDataURL('image/png');
}`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html,<!doctype html><title>icon</title>');
  for (const job of JOBS) {
    const src = `data:image/png;base64,${fs.readFileSync(job.from).toString('base64')}`;
    const out = await win.webContents.executeJavaScript(`(${DRAW})(${JSON.stringify(src)})`);
    fs.writeFileSync(job.to, Buffer.from(out.split(',')[1], 'base64'));
    console.log(`wrote ${path.relative(ROOT, job.to)}`);
  }
  app.quit();
}).catch((e) => { console.error(e); app.exit(1); });
