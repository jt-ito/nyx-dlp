// Downloads the app's own installer. A dropped or stalled connection fails (and removes the partial
// file) rather than leaving the update waiting forever.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

function downloadAppUpdateFile(url, dir, assetName, version, onProgress, idleMs = 60000) {
  fs.mkdirSync(dir, { recursive: true });
  const targetPath = path.join(dir, path.basename(assetName || 'nyx-dlp-update'));

  return new Promise((resolve, reject) => {
    let file = null;
    const fail = (err) => {
      if (file) file.destroy();
      try { fs.unlinkSync(targetPath); } catch (_) {}
      reject(err);
    };
    const download = (targetUrl, redirects = 5) => {
      if (redirects < 0) return fail(new Error('Too many redirects while downloading update'));
      const lib = targetUrl.startsWith('http:') ? http : https;
      const req = lib.get(targetUrl, { headers: { 'User-Agent': 'nyx-dlp-app/' + version }, timeout: idleMs }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, targetUrl).toString();
          if (targetUrl.startsWith('https:') && !next.startsWith('https:')) return fail(new Error('Update download was redirected off https'));
          return download(next, redirects - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return fail(new Error(`Update download failed with status ${res.statusCode}`));
        }
        const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
        let downloadedBytes = 0;
        file = fs.createWriteStream(targetPath);
        res.on('data', (chunk) => {
          downloadedBytes += chunk.length;
          const percent = totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0;
          if (onProgress) onProgress({ percent, downloadedBytes, totalBytes, status: 'downloading' });
        });
        res.on('close', () => { if (!res.complete) fail(new Error('The connection dropped while downloading the update. Try again.')); });
        file.on('error', fail);
        file.on('finish', () => file.close(() => {
          if (!res.complete) return;
          if (onProgress) onProgress({ percent: 100, downloadedBytes: totalBytes, totalBytes, status: 'complete' });
          resolve({ filePath: targetPath, assetName });
        }));
        res.pipe(file);
      });
      req.on('timeout', () => req.destroy(new Error('Update download timed out')));
      req.on('error', fail);
    };
    download(url);
  });
}

module.exports = { downloadAppUpdateFile };
