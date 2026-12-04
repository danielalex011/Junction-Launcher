'use strict';
// One Junction per data folder. The release and the dev build are separate apps (each with its own single-instance lock) that can
// point at the same data folder; two of them writing instances, settings and accounts at once would break things.
// The lock is a named pipe (a local socket elsewhere) named after the data folder: the system drops it when the process ends, even
// after a crash, so it never goes stale. Whoever asks the holder gets its name back, for the "already open" message.
// Plain Node: never requires Electron.
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function lockName(dataRoot, platform = process.platform) {
  const full = path.resolve(dataRoot);
  const key = platform === 'win32' ? full.toLowerCase() : full;
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
  return platform === 'win32' ? `\\\\.\\pipe\\junction-data-${hash}` : path.join(os.tmpdir(), `junction-data-${hash}.sock`);
}

/** Asks the app holding the lock who it is. Resolves { name, pid }, or null when it doesn't answer (it still holds the lock). */
function askHolder(name, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let buf = '';
    const sock = net.connect(name);
    const done = (v) => { clearTimeout(timer); sock.destroy(); resolve(v); };
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('data', (d) => { buf += d; if (buf.length > 4096) done(null); });
    sock.on('end', () => { try { const j = JSON.parse(buf); done({ name: String(j.name || 'Junction'), pid: Number(j.pid) || null }); } catch { done(null); } });
    sock.on('error', (e) => done({ error: e.code }));
  });
}

function listen(server, name) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => { server.off('listening', onOk); reject(e); };
    const onOk = () => { server.off('error', onErr); resolve(); };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(name);
  });
}

/**
 * Takes the data-folder lock for this app.
 * Resolves { ok: true, release() } or { ok: false, holder: { name, pid } | null }.
 */
async function acquireDataLock(dataRoot, { name = 'Junction', pid = process.pid, platform = process.platform } = {}) {
  const lock = lockName(dataRoot, platform);
  const answer = JSON.stringify({ name, pid });
  for (let attempt = 0; attempt < 2; attempt++) {
    const server = net.createServer((sock) => { sock.on('error', () => {}); sock.end(answer); });
    try {
      await listen(server, lock);
      server.unref(); // never keeps the app alive on its own
      server.on('error', () => {});
      return { ok: true, name: lock, release: () => new Promise((r) => server.close(() => r())) };
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      const holder = await askHolder(lock);
      // A socket file left behind by a crash (not on Windows, where pipes vanish with their process): clear it and try again.
      if (holder?.error && platform !== 'win32' && attempt === 0 && ['ECONNREFUSED', 'ENOENT'].includes(holder.error)) {
        try { fs.unlinkSync(lock); } catch { /* someone else did */ }
        continue;
      }
      return { ok: false, holder: holder && !holder.error ? holder : null };
    }
  }
  return { ok: false, holder: null };
}

/** What the second app says instead of starting. */
const alreadyOpenMessage = (holder) => `${holder?.name || 'Junction'} is already open. Close it first.`;

module.exports = { lockName, acquireDataLock, alreadyOpenMessage };
