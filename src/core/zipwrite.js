'use strict';
// A small zip writer that writes one file at a time to disk, so a world of several GB never sits in memory as a whole
// (adm-zip builds the archive in memory). Each file is deflated on its own; ZIP64 records are added when the archive
// passes 4 GB or 65535 files. Pure Node, no Electron.
const fs = require('fs');
const fsp = fs.promises;
const zlib = require('zlib');
const { promisify } = require('util');

const deflateRaw = promisify(zlib.deflateRaw);
const MAX32 = 0xffffffff;
const MAX_FILE = 1.5 * 1024 ** 3; // one file is read whole before it is packed

/** MS-DOS date and time of a Date. */
function dosTime(d) {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * Opens `outPath` for writing. add(name, filePath) packs a file (name uses forward slashes), finish() writes the
 * central directory and closes it, abort() closes it and deletes the half-written file.
 */
async function createZip(outPath) {
  const fh = await fsp.open(outPath, 'w');
  let offset = 0;
  const entries = [];
  const write = async (buf) => { await fh.write(buf, 0, buf.length, offset); offset += buf.length; };

  async function add(name, filePath, { mtime } = {}) {
    const st = await fsp.stat(filePath);
    if (st.size > MAX_FILE) throw new Error(`${name} is too big to put in a zip backup (over 1.5 GB).`);
    const data = await fsp.readFile(filePath);
    const crc = zlib.crc32(data) >>> 0;
    let body = await deflateRaw(data);
    let method = 8;
    if (body.length >= data.length) { body = data; method = 0; } // already compressed (region files often are)
    const nameBuf = Buffer.from(name, 'utf8');
    const { time, date } = dosTime(mtime || st.mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const at = offset;
    await write(Buffer.concat([local, nameBuf]));
    await write(body);
    entries.push({ nameBuf, method, time, date, crc, csize: body.length, size: data.length, at });
  }

  async function finish() {
    const cdStart = offset;
    for (const e of entries) {
      const big = e.at >= MAX32;
      const extra = big ? Buffer.alloc(12) : Buffer.alloc(0);
      if (big) { extra.writeUInt16LE(0x0001, 0); extra.writeUInt16LE(8, 2); extra.writeBigUInt64LE(BigInt(e.at), 4); }
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0);
      c.writeUInt16LE(big ? 45 : 20, 4);
      c.writeUInt16LE(big ? 45 : 20, 6);
      c.writeUInt16LE(0x0800, 8);
      c.writeUInt16LE(e.method, 10);
      c.writeUInt16LE(e.time, 12);
      c.writeUInt16LE(e.date, 14);
      c.writeUInt32LE(e.crc, 16);
      c.writeUInt32LE(e.csize, 20);
      c.writeUInt32LE(e.size, 24);
      c.writeUInt16LE(e.nameBuf.length, 28);
      c.writeUInt16LE(extra.length, 30);
      c.writeUInt32LE(big ? MAX32 : e.at, 42);
      await write(Buffer.concat([c, e.nameBuf, extra]));
    }
    const cdSize = offset - cdStart;
    const zip64 = cdStart >= MAX32 || cdSize >= MAX32 || entries.length >= 0xffff;
    if (zip64) {
      const recAt = offset;
      const rec = Buffer.alloc(56);
      rec.writeUInt32LE(0x06064b50, 0);
      rec.writeBigUInt64LE(44n, 4);
      rec.writeUInt16LE(45, 12);
      rec.writeUInt16LE(45, 14);
      rec.writeBigUInt64LE(BigInt(entries.length), 24);
      rec.writeBigUInt64LE(BigInt(entries.length), 32);
      rec.writeBigUInt64LE(BigInt(cdSize), 40);
      rec.writeBigUInt64LE(BigInt(cdStart), 48);
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(0x07064b50, 0);
      loc.writeBigUInt64LE(BigInt(recAt), 8);
      loc.writeUInt32LE(1, 16);
      await write(Buffer.concat([rec, loc]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(entries.length, 0xffff), 8);
    end.writeUInt16LE(Math.min(entries.length, 0xffff), 10);
    end.writeUInt32LE(Math.min(cdSize, MAX32), 12);
    end.writeUInt32LE(Math.min(cdStart, MAX32), 16);
    await write(end);
    await fh.close();
    return { files: entries.length, bytes: offset };
  }

  async function abort() {
    await fh.close().catch(() => {});
    await fsp.rm(outPath, { force: true }).catch(() => {});
  }

  return { add, finish, abort };
}

module.exports = { createZip };
