'use strict';
// Made-up Minecraft screenshots for UI checks: simple landscapes, a different colour each, spread over the last months.
//   node tools/fake-shots.js <data folder> [how many]     # shared out over the instances in that folder; use a demo folder
// tools/ui-check.js uses it too, on its own copy of the data.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { crc32, PNG_MAGIC } = require('../src/core/png');

/** A plain RGB PNG: sky, sun and two rows of hills. */
function landscape(seed, width = 640, height = 360) {
  const hue = (k) => 90 + Math.round(80 * Math.sin(seed * 1.7 + k * 2.1));
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const far = height * (0.55 + 0.08 * Math.sin(x / 60 + seed));
      const near = height * (0.74 + 0.07 * Math.sin(x / 34 + seed * 3));
      const sun = (x - width * 0.75) ** 2 + (y - height * 0.22) ** 2 < (height * 0.08) ** 2;
      const c = y > near ? [hue(0) >> 1, 70 + (hue(1) >> 2), hue(2) >> 1] : y > far ? [hue(0), 110, hue(2)] : sun ? [255, 236, 170] : [hue(1), hue(2) + 40, 205 - (y >> 2)];
      const at = y * (width * 3 + 1) + 1 + x * 3;
      for (let i = 0; i < 3; i++) rows[at + i] = Math.max(0, Math.min(255, c[i]));
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from(PNG_MAGIC), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const stamp = (t) => { const p = (n) => String(n).padStart(2, '0'); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}_${p(t.getHours())}.${p(t.getMinutes())}.${p(t.getSeconds())}`; };

/** Adds `count` pictures to the instances in a data folder. Returns how many were written. */
function addShots(dataDir, count = 12, { now = Date.now() } = {}) {
  const root = path.join(dataDir, 'instances');
  const ids = fs.readdirSync(root).filter((id) => fs.existsSync(path.join(root, id, 'instance.json')));
  if (!ids.length) return 0;
  const pictures = Array.from({ length: Math.min(count, 24) }, (_, i) => landscape(i));
  for (let i = 0; i < count; i++) {
    const dir = path.join(root, ids[i % ids.length], 'minecraft', 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${stamp(new Date(now - i * 9.3 * 3600e3 * (count > 200 ? 0.5 : 5)))}.png`), pictures[i % pictures.length]);
  }
  return count;
}

module.exports = { addShots, landscape };
if (require.main === module) {
  if (!process.argv[2]) { console.error('Usage: node tools/fake-shots.js <data folder> [how many]'); process.exit(2); }
  console.log(`${addShots(path.resolve(process.argv[2]), Number(process.argv[3]) || 12)} screenshots added`);
}
