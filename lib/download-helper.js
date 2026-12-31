const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');
const { fetchText, sha256File } = require('./verify-binary');

// curl's --progress-bar writes a raw "######## 45.2%" bar (with carriage returns and half-drawn
// fragments) to stderr. Turn a chunk of it into a clean percentage, or null if it has none.
function curlPercent(chunk) {
  const all = String(chunk).match(/(\d+(?:\.\d+)?)%/g);
  if (!all) return null;
  return parseFloat(all[all.length - 1]);
}

function downloadOnce(url, dest, sendLog = console.log, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (maxRedirects < 0) {
      return reject(new Error('Too many redirects while downloading'));
    }

    // Try fast system curl if on Linux/macOS
    if (os.platform() !== 'win32') {
      try {
        const curl = spawn('curl', ['-fL', '--progress-bar', '-o', dest, url]);
        let lastReport = 0;
        curl.stderr.on('data', (d) => {
          const pct = curlPercent(d);
          const now = Date.now();
          if (pct !== null && now - lastReport > 1500) {
            lastReport = now;
            sendLog(`[setup] Downloading: ${pct.toFixed(1)}%...`);
          }
        });
        curl.on('close', (code) => {
          if (code === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 1000) {
            return resolve();
          }
          // If curl failed, fallback to native node stream
          downloadWithNodeHttp(url, dest, sendLog, maxRedirects).then(resolve).catch(reject);
        });
        curl.on('error', () => {
          downloadWithNodeHttp(url, dest, sendLog, maxRedirects).then(resolve).catch(reject);
        });
        return;
      } catch (_) {
        // Fallback to node http
      }
    }

    downloadWithNodeHttp(url, dest, sendLog, maxRedirects).then(resolve).catch(reject);
  });
}

function downloadWithNodeHttp(url, dest, sendLog, maxRedirects) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) nyx-dlp/3.0',
        'Accept': '*/*'
      },
      timeout: 45000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        let redirectUrl = res.headers.location;
        if (!redirectUrl.startsWith('http')) {
          const u = new URL(url);
          redirectUrl = `${u.protocol}//${u.host}${redirectUrl}`;
        }
        res.resume();
        return downloadOnce(redirectUrl, dest, sendLog, maxRedirects - 1).then(resolve).catch(reject);
      }

      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Server responded with HTTP ${res.statusCode}`));
      }

      const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
      let downloadedBytes = 0;
      let lastLogTime = 0;

      const fileStream = fs.createWriteStream(dest);

      res.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        const now = Date.now();
        if (now - lastLogTime > 1500 && totalBytes > 0) {
          lastLogTime = now;
          const pct = ((downloadedBytes / totalBytes) * 100).toFixed(1);
          const mbDown = (downloadedBytes / 1048576).toFixed(1);
          const mbTotal = (totalBytes / 1048576).toFixed(1);
          sendLog(`[setup] Downloading: ${pct}% (${mbDown} MB / ${mbTotal} MB)...`);
        }
      });

      res.pipe(fileStream);

      fileStream.on('finish', () => {
        fileStream.close(() => resolve());
      });

      fileStream.on('error', (err) => {
        fs.unlink(dest, () => {});
        reject(err);
      });
    });

    req.on('timeout', () => {
      req.destroy();
      fs.unlink(dest, () => {});
      reject(new Error('Connection timed out'));
    });

    req.on('error', (err) => {
      fs.unlink(dest, () => {});
      reject(err);
    });
  });
}

// GitHub lists a SHA-256 for release files (older uploads have none). Returns null when there is
// nothing to compare against; like verifyBinary, only a real mismatch fails a download.
async function githubSha256(url, get = fetchText) {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/(?:latest\/download|download\/([^/]+))\/([^/?]+)$/.exec(url);
  if (!m) return null;
  const [, repo, tag, name] = m;
  try {
    const release = JSON.parse(await get(`https://api.github.com/repos/${repo}/releases/${tag ? 'tags/' + tag : 'latest'}`));
    const asset = (release.assets || []).find(a => a.name === decodeURIComponent(name));
    return /^sha256:([0-9a-f]{64})$/i.exec(asset?.digest || '')?.[1].toLowerCase() || null;
  } catch (_) { return null; }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const TRANSIENT = /timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|HTTP 5\d\d|EBUSY|EPERM|EACCES|failed verification/i;

// Downloads to a side file and swaps it into place, so a binary that is still in use (or a download that fails
// half way) never leaves `dest` broken, and transient failures are retried instead of surfacing on the first try.
async function downloadFileWithProgress(url, dest, sendLog = console.log, maxRedirects = 5, validate = null) {
  const tmp = dest + '.download';
  let lastErr;
  const sha256 = await githubSha256(url);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await downloadOnce(url, tmp, sendLog, maxRedirects);
      if (sha256 && await sha256File(tmp) !== sha256) throw new Error('Downloaded file failed verification: checksum does not match the published one');
      if (validate) await validate(tmp);   // throws to reject a bad file before it replaces the working one
      // Windows holds a running or freshly scanned .exe for a moment; wait for it instead of failing
      for (let i = 0; ; i++) {
        try { fs.renameSync(tmp, dest); break; } catch (e) {
          if (i >= 20 || !/EBUSY|EPERM|EACCES/.test(e.code || '')) throw e;
          await sleep(500);
        }
      }
      return;
    } catch (err) {
      lastErr = err;
      try { fs.unlinkSync(tmp); } catch (_) {}
      if (attempt === 3 || !TRANSIENT.test(`${err.code || ''} ${err.message || ''}`)) break;
      sendLog(`[setup] Download hiccup (${err.message}); retrying (${attempt + 1}/3)...`);
      await sleep(1500 * attempt);
    }
  }
  throw lastErr;
}

module.exports = {
  downloadFileWithProgress,
  githubSha256,
  curlPercent
};
