'use strict';
// Reading what is inside a jar, the way Java reads it: by the zip's table of contents. Only for looking (nothing is ever
// extracted to disk). The zip library refuses a whole archive that lists one name twice, which Java accepts and a few
// real mods do (ars_nouveau 5.14.0), so their contents would be invisible to the mod checks.
const fs = require('fs');
const zlib = require('zlib');

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const MAX_ENTRY = 64 * 1024 * 1024; // nothing Junction reads from a jar is anywhere near this

function directory(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) if (buf.readUInt32LE(i) === EOCD) { end = i; break; }
  if (end < 0) throw new Error('not a zip file');
  let count = buf.readUInt16LE(end + 10);
  let size = buf.readUInt32LE(end + 12);
  let offset = buf.readUInt32LE(end + 16);
  let tail = end;
  if (end >= 20 && buf.readUInt32LE(end - 20) === 0x07064b50) { // zip64: more than 65535 files
    const at = buf.indexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]), Math.max(0, end - 20 - 4096));
    if (at >= 0) { count = Number(buf.readBigUInt64LE(at + 32)); size = Number(buf.readBigUInt64LE(at + 40)); offset = Number(buf.readBigUInt64LE(at + 48)); tail = at; }
  }
  const shift = tail - size - offset; // bytes stuck in front of the archive
  const entries = new Map();
  let at = offset + shift;
  for (let i = 0; i < count; i++) {
    if (at < 0 || at + 46 > buf.length || buf.readUInt32LE(at) !== CENTRAL) throw new Error('broken zip file');
    const name = buf.toString('utf8', at + 46, at + 46 + buf.readUInt16LE(at + 28));
    entries.set(name, { method: buf.readUInt16LE(at + 10), size: buf.readUInt32LE(at + 20), local: buf.readUInt32LE(at + 42) + shift });
    at += 46 + buf.readUInt16LE(at + 28) + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return entries;
}

/** A jar from a path or a buffer: { names, has(name), read(name) -> Buffer or null }. Throws when it is not a zip. */
function openJar(source) {
  const buf = Buffer.isBuffer(source) ? source : fs.readFileSync(source);
  const entries = directory(buf);
  const read = (name) => {
    const e = entries.get(name);
    if (!e) return null;
    try {
      const from = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
      const data = buf.subarray(from, from + e.size);
      if (e.method === 0) return data;
      return e.method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY }) : null;
    } catch { return null; }
  };
  return { names: [...entries.keys()], has: (name) => entries.has(name), read };
}

module.exports = { openJar };
