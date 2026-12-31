// HTTP fetching for playlists and stream fragments. A connection that drops or stalls halfway is an
// error that gets retried, never a promise that stays pending.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { pipeline } = require('stream');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';

// One GET, redirects followed. `consume(res, done)` reads the body.
function request(url, { headers, signal, timeout = 15000 }, consume, hops = 0) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https') ? https : http).get(url, { headers: { 'User-Agent': UA, ...headers }, signal }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 5) {
        res.resume();
        return resolve(request(new URL(res.headers.location, url).toString(), { headers, signal, timeout }, consume, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      consume(res, (err, value) => (err ? reject(err) : resolve(value)));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
  });
}

// Waits grow up to 15s, so the default 8 tries ride out about a minute offline. A 404 and the like stay quick.
async function retry(fn, { retries = 8, stopped, delay = 1000 }) {
  for (let i = 1; ; i++) {
    if (stopped && stopped()) throw new Error('Stopped by user');
    try { return await fn(); } catch (e) {
      if (i >= retries || (stopped && stopped())) throw e;
      await new Promise((r) => setTimeout(r, /^HTTP 4/.test(e.message) ? delay : Math.min(15 * delay, delay * 2 ** (i - 1))));
    }
  }
}

function fetchToFile(url, dest, opts = {}) {
  return retry(() => request(url, opts, (res, done) => pipeline(res, fs.createWriteStream(dest), done)), opts);
}

// Resolves { text, url }: url is where the text came from after redirects, for resolving relative lines.
function fetchText(url, opts = {}) {
  return retry(() => request(url, opts, (res, done) => {
    const chunks = [];
    const from = res.req.protocol + '//' + res.req.getHeader('host') + res.req.path;
    pipeline(res, new (require('stream').Writable)({ write(c, _e, cb) { chunks.push(c); cb(); } }), (err) => done(err, { text: Buffer.concat(chunks).toString('utf8'), url: from }));
  }), { retries: 4, ...opts });
}

// Downloads the http(s) segments of a playlist into `dir` and returns the lines pointing at the local copies.
async function localizePlaylist(lines, dir, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const jobs = [];
  const local = (url) => {
    const name = `seg_${String(jobs.length).padStart(5, '0')}${path.extname(new URL(url).pathname) || '.ts'}`;
    jobs.push({ url, dest: path.join(dir, name) });
    return `${path.basename(dir)}/${name}`; // relative to a playlist saved next to `dir`
  };
  const out = lines.map((line) => {
    if (/^https?:\/\//i.test(line)) return local(line);
    return line.replace(/^(#EXT-X-MAP:URI=")(https?:\/\/[^"]+)"/i, (_m, head, url) => `${head}${local(url)}"`);
  });
  let next = 0, failed = false;
  const stopped = () => failed || !!(opts.stopped && opts.stopped());
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      try { await fetchToFile(job.url, job.dest, { ...opts, stopped }); } catch (e) { failed = true; throw e; }
    }
  };
  const results = await Promise.allSettled(Array.from({ length: 8 }, worker));
  const bad = results.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  return out;
}

module.exports = { fetchToFile, fetchText, localizePlaylist };
