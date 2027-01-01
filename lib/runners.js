const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { pauseProcess, resumeProcess, killProcess } = require('./runner-utils');
const { getYtdlpPath, ensureYtdlp } = require('./ensure-ytdlp');
const { ensureBgutilPlugin } = require('./ensure-bgutil-plugin');
const { getFfmpegPath, getFfprobePath, ensureFfmpeg } = require('./ensure-ffmpeg');
const { fetchToFile, fetchText, localizePlaylist } = require('./net-fetch');

const { getIaPath, ensureIa } = require('./ensure-ia');
const { ensureAria2c } = require('./ensure-aria2c');
const { ensureStreamlink, getStreamlinkPath } = require('./ensure-streamlink');
const { ensureTreespend } = require('./ensure-treespend');
const { getYpdlPath, ensureYpdl } = require('./ensure-ypdl');
const { resolveTwitchVodMetadata, getFfmpegMetadataArgs, sanitizeFilename, isTwitchVodUrl, resolveTwitchSubOnlyVod } = require('./twitch-meta');
const { isKickVodUrl, isKickM3u8Url, resolveKickVod, resolveKickM3u8Metadata } = require('./kick-meta');
const { getVendorDir } = require('./vendor-dir');

const activeProcs = new Map();

// Augment PATH strictly with specific vendor tool subdirectories needed by child processes:
// 1. 'ffmpeg': Core media processing binaries (ffmpeg, ffprobe). External tools (yt-dlp, streamlink, and custom ffmpeg post-processors)
//    internally shell out to ffmpeg/ffprobe by bare command name during stream extraction, container remuxing, and stream merging.
// 2. 'deno': Standalone JavaScript runtime. Invoked by bare name by yt-dlp and extractor plugins when solving client-side JavaScript
//    challenges, bot-guard puzzles, or token generation scripts on YouTube and other protected media platforms.
// 3. 'ytdlp': Standalone yt-dlp executable directory. Present on PATH for any helper utilities or sub-commands expecting standard discovery.
// 4. 'gallery-dl': Standalone image scraper directory, discoverable if external helper tasks or hooks shell out to gallery-dl.
// 5. 'ia': Internet Archive CLI directory, discoverable for archive.org helper scripts and metadata commands.
// 6. 'treespend': Windows-only native NT process tree suspension binary (NtSuspendProcess), invoked during process pause/resume operations.
//
// Security & Safety Architecture:
// - Direct Tool Invocations: All processes directly spawned by nyx-dlp runners (spawn/exec) explicitly use absolute binary paths
//   resolved via getVendorDir(). PATH lookup is never consulted for primary tool execution.
// - Subprocess Inter-Discovery: PATH augmentation exists solely for secondary child-to-sibling lookups (e.g. yt-dlp -> deno/ffmpeg).
// - Root Isolation: We deliberately DO NOT prepend parent vendor root folders ('vendor/' or 'data/vendor/') to PATH. Only the explicit,
//   isolated tool subdirectories above are included, preventing binary shadowing or DLL/executable hijacking on shared or removable media.
const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
const vendorPaths = [
  getVendorDir('ytdlp'),
  getVendorDir('ffmpeg'),
  getVendorDir('gallery-dl'),
  getVendorDir('deno'),
  getVendorDir('ia'),
  getVendorDir('treespend')
].filter(Boolean);

// On macOS and Linux, GUI apps (DMG, AppImage) do not inherit user shell profiles (~/.zshrc, ~/.bashrc).
// Ensure common user and package manager binary paths (Homebrew, .local/bin) are included in PATH.
const unixExtraPaths = [];
if (process.platform === 'darwin') {
  unixExtraPaths.push('/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin'));
} else if (process.platform === 'linux') {
  unixExtraPaths.push(path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin');
}

const enhancedPath = [...vendorPaths, ...unixExtraPaths, process.env[pathKey] || ''].join(path.delimiter);

const baseEnv = {
  ...process.env,
  [pathKey]: enhancedPath,
  PYTHONUNBUFFERED: '1',
  PYTHONIOENCODING: 'utf-8'
};

let cachedBestEncoder = null;
let cachedH264Encoder = null;

function getBestVideoEncoder(ffmpegPath) {
  if (cachedBestEncoder) return cachedBestEncoder;
  const encoders = [
    'hevc_nvenc', 'hevc_amf', 'hevc_qsv', 'hevc_videotoolbox', 'hevc_vaapi',
    'h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_videotoolbox', 'h264_vaapi'
  ];

  for (const enc of encoders) {
    try {
      const args = ['-hide_banner', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=1', '-c:v', enc, '-t', '1', '-f', 'null', '-'];
      require('child_process').execFileSync(ffmpegPath, args, { stdio: 'ignore' });
      cachedBestEncoder = enc;
      return enc;
    } catch (e) { }
  }
  cachedBestEncoder = 'libx264';
  return 'libx264';
}

function getBestH264Encoder(ffmpegPath) {
  if (cachedH264Encoder) return cachedH264Encoder;
  const encoders = ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_videotoolbox', 'h264_vaapi'];
  for (const enc of encoders) {
    try {
      const args = ['-hide_banner', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=1', '-c:v', enc, '-t', '1', '-f', 'null', '-'];
      require('child_process').execFileSync(ffmpegPath, args, { stdio: 'ignore' });
      cachedH264Encoder = enc;
      return enc;
    } catch (e) { }
  }
  cachedH264Encoder = 'libx264';
  return 'libx264';
}

function hasGpuEncoder(ffmpegPath) {
  const enc = getBestH264Encoder(ffmpegPath);
  return enc && enc !== 'libx264';
}

function sanitizeStreamUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  let u = rawUrl.trim();
  // Strip surrounding quotes
  if ((u.startsWith('"') && u.endsWith('"')) || (u.startsWith("'") && u.endsWith("'"))) {
    u = u.slice(1, -1).trim();
  }
  // Strip DevTools copy-as-curl or command prefix artifacts
  u = u.replace(/^(?:curl|streamlink|yt-dlp)\s+/i, '');
  // Strip scheme prefixes like hls://, dash://, hls+http://, hls+https://
  u = u.replace(/^(?:hls\+https?|hls|dash):\/\/(https?:\/\/)/i, '$1');
  u = u.replace(/^(?:hls|dash):\/\//i, 'https://');
  // Vimeo playlist.json -> playlist.m3u8
  if (u.includes('vimeo') && u.includes('/playlist.json')) {
    u = u.replace('/playlist.json', '/playlist.m3u8');
  }
  return u;
}

function hmsToSecs(ts, isEndTime = false) {
  if (!ts) return 0;
  let str = String(ts).trim();
  if (!str) return 0;

  let result = 0;
  let hasExplicitFraction = false;

  if (/^\d+(\.\d+)?$/.test(str)) {
    hasExplicitFraction = str.includes('.');
    result = parseFloat(str);
  } else if (str.includes(':')) {
    const rawParts = str.split(':');
    if (rawParts.length === 4) {
      const h = Number(rawParts[0]);
      const m = Number(rawParts[1]);
      const s = Number(rawParts[2]);
      const ms = Number('0.' + rawParts[3]);
      if (!isNaN(h) && !isNaN(m) && !isNaN(s) && !isNaN(ms)) {
        hasExplicitFraction = true;
        result = h * 3600 + m * 60 + s + ms;
      }
    } else {
      const parts = rawParts.map(Number);
      if (!parts.some(isNaN)) {
        hasExplicitFraction = rawParts[rawParts.length - 1].includes('.');
        if (parts.length === 3) result = parts[0] * 3600 + parts[1] * 60 + parts[2];
        else if (parts.length === 2) result = parts[0] * 60 + parts[1];
        else result = parts[0];
      }
    }
  } else if (str.includes('.')) {
    const dotParts = str.split('.');
    if (dotParts.length >= 3) {
      const h = Number(dotParts[0]);
      const m = Number(dotParts[1]);
      const s = dotParts.length >= 4 ? Number(dotParts[2] + '.' + dotParts[3]) : Number(dotParts[2]);
      if (!isNaN(h) && !isNaN(m) && !isNaN(s)) {
        hasExplicitFraction = dotParts.length >= 4;
        result = h * 3600 + m * 60 + s;
      }
    }
  }

  if (result === 0) {
    const parts = str.split(/[\s,]+/).map(Number);
    if (!parts.some(isNaN) && parts.length > 0) {
      if (parts.length === 3) result = parts[0] * 3600 + parts[1] * 60 + parts[2];
      else if (parts.length === 2) result = parts[0] * 60 + parts[1];
      else result = parts[0];
    }
  }

  if (isEndTime && !hasExplicitFraction && result > 0) {
    result += 0.999;
  }

  return result;
}

async function safeReplaceFile(srcFixed, destTarget) {
  if (!srcFixed || !fs.existsSync(srcFixed)) return false;
  try {
    const fixedSize = fs.statSync(srcFixed).size;
    if (fixedSize < 1000) return false;
  } catch (e) {
    return false;
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      if (fs.existsSync(destTarget)) {
        try {
          fs.unlinkSync(destTarget);
        } catch (unlinkErr) {
          const staleBackup = `${destTarget}.stale_${Date.now()}_${attempt}`;
          try {
            fs.renameSync(destTarget, staleBackup);
            setTimeout(() => { try { fs.unlinkSync(staleBackup); } catch (e) { } }, 3000);
          } catch (renameErr) {
            await new Promise(r => setTimeout(r, 600));
            continue;
          }
        }
      }
      fs.renameSync(srcFixed, destTarget);
      return true;
    } catch (err) {
      await new Promise(r => setTimeout(r, 600));
    }
  }

  // If replacing failed, do NOT delete srcFixed; rename srcFixed to destTarget directly
  try {
    if (!fs.existsSync(destTarget)) {
      fs.renameSync(srcFixed, destTarget);
      return true;
    }
  } catch (e) { }
  return false;
}

async function fixTimestamps(filePath, broadcast) {
  if (!filePath || !fs.existsSync(filePath)) return;
  const ffmpeg = getFfmpegPath();
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  const fixedOut = path.join(dir, `${base}_fixed_${Date.now()}${ext}`);

  broadcast({ type: 'stdout', text: `\n▶ [Post-Process] Normalizing 00:00:00 start timestamp & duration (lossless remux)...\n` });

  const args = ['-y', '-ss', '0', '-i', filePath, '-c', 'copy', '-map', '0:v', '-map', '0:a', '-avoid_negative_ts', 'make_zero', '-fflags', '+genpts+discardcorrupt', '-map_chapters', '-1', fixedOut];

  const remuxProc = spawn(ffmpeg, args, { cwd: dir });
  activeProcs.set(remuxProc.pid, remuxProc);
  broadcast({ type: 'pid', pid: remuxProc.pid });

  remuxProc.stderr.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));
  remuxProc.stdout.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));

  const remuxCode = await new Promise(resolve => remuxProc.on('close', resolve));
  activeProcs.delete(remuxProc.pid);

  if (remuxCode === 0 && fs.existsSync(fixedOut) && fs.statSync(fixedOut).size > 1000) {
    const replaced = await safeReplaceFile(fixedOut, filePath);
    if (replaced) {
      broadcast({ type: 'stdout', text: `\n✔ [Post-Process] Video duration and start timestamp successfully normalized.\n` });
    } else {
      broadcast({ type: 'stdout', text: `\n✔ [Post-Process] Normalized video saved as ${path.basename(fixedOut)}.\n` });
    }
  }
}

async function resolveTempFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  try {
    const files = fs.readdirSync(dir);
    for (const file of files) {
      if (file.includes('.temp.') || file.endsWith('.temp')) {
        const tempPath = path.join(dir, file);
        const targetName = file.replace(/\.temp(?=\.|$)/g, '');
        const targetPath = path.join(dir, targetName);

        await new Promise(r => setTimeout(r, 600));
        const ok = await safeReplaceFile(tempPath, targetPath);
        if (ok) return targetPath;
      }
    }
  } catch (e) { }
  return null;
}

function getFolderName(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtube.com')) {
      if (u.pathname.includes('/live/')) return (u.pathname.split('/').pop() || 'live').slice(0, 64);
      return (u.searchParams.get('v') || u.pathname.split('/').pop() || 'download').slice(0, 64);
    }
    if (u.hostname.includes('youtu.be')) {
      return (u.pathname.split('/').pop() || 'download').slice(0, 64);
    }
    let name = u.pathname.split('/').pop();
    if (!name) name = u.hostname;
    let clean = name.replace(/[^a-zA-Z0-9_\-]/g, '_');
    if (clean.length > 40) {
      const hash = crypto.createHash('md5').update(url).digest('hex').slice(0, 8);
      clean = clean.slice(0, 24) + '_' + hash;
    }
    return clean || ('download_' + Date.now());
  } catch (e) {
    return 'download_' + Date.now();
  }
}

function isChannelOrPlaylist(url) {
  if (!url) return false;
  return url.includes('/@') || url.includes('/channel/') || url.includes('/c/') || url.includes('/user/') || url.includes('playlist?list=');
}

function getChannelFolderName(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    let name = '';
    for (const p of parts) {
      if (p.startsWith('@')) { name = p; break; }
      if (['channel', 'c', 'user'].includes(p)) {
        const idx = parts.indexOf(p);
        if (idx >= 0 && idx < parts.length - 1) { name = parts[idx + 1]; break; }
      }
    }
    if (!name && u.searchParams.has('list')) name = 'playlist_' + u.searchParams.get('list');
    if (!name) name = 'channel_' + Date.now();
    let clean = name.replace(/[^a-zA-Z0-9_\-]/g, '_');
    if (clean.length > 40) {
      const hash = crypto.createHash('md5').update(url).digest('hex').slice(0, 8);
      clean = clean.slice(0, 24) + '_' + hash;
    }
    return clean;
  } catch (e) { }
  return 'channel_' + Date.now();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const cleanupDir = async (dir, retries = 8) => {
  if (!dir || !fs.existsSync(dir)) return;
  for (let i = 0; i < retries; i++) {
    try {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir);
      for (const entry of entries) {
        const fullPath = path.join(dir, entry);
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } else {
            fs.unlinkSync(fullPath);
          }
        } catch (_) {}
      }
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      await sleep(600);
    }
  }
};

const lastTouched = (dir) => Math.max(fs.statSync(dir).mtimeMs,
  ...fs.readdirSync(dir).map((n) => { try { return fs.statSync(path.join(dir, n)).mtimeMs; } catch (_) { return Date.now(); } }));

const sweepStaleTempFolders = async (dir) => {
  try {
    if (!dir || !fs.existsSync(dir)) return;
    const items = fs.readdirSync(dir);
    for (const item of items) {
      if (
        item.startsWith('.temp_hls_') || item.startsWith('temp_hls_') ||
        item.startsWith('.temp_m3u8_native_') || item.startsWith('temp_m3u8_native_') ||
        item.startsWith('.temp_repair_') || item.startsWith('temp_repair_') ||
        item.startsWith('concat_temp_')
      ) {
        // shortcut: only folders untouched for a day, so another job's working folder is never taken; leftovers wait that long
        if (lastTouched(path.join(dir, item)) > Date.now() - 24 * 60 * 60 * 1000) continue;
        await cleanupDir(path.join(dir, item));
      }
    }
  } catch (_) {}
};

async function moveFilesUp(tempDir, targetDir) {
  if (!fs.existsSync(tempDir)) return;
  try {
    const files = fs.readdirSync(tempDir);
    for (const file of files) {
      const src = path.join(tempDir, file);
      let dest = path.join(targetDir, file);
      if (fs.existsSync(dest)) {
        const ext = path.extname(file);
        const name = path.basename(file, ext);
        let counter = 1;
        while (fs.existsSync(dest)) {
          dest = path.join(targetDir, `${name} (${counter})${ext}`);
          counter++;
        }
      }
      // Retry with backoff: large files can be transiently locked right after ffmpeg
      // finishes writing them (antivirus real-time scan, Windows Search indexing, or a
      // not-yet-fully-released handle from the ffmpeg/yt-dlp process itself). Only
      // retry on EBUSY/EPERM specifically — anything else is a real error, fail fast.
      const maxAttempts = 6;
      let lastErr = null;
      let moved = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          fs.renameSync(src, dest);
          moved = true;
          break;
        } catch (e) {
          lastErr = e;
          if (e.code !== 'EBUSY' && e.code !== 'EPERM') throw e;
          if (attempt < maxAttempts) {
            console.error(`[moveFilesUp] rename locked (attempt ${attempt}/${maxAttempts}), retrying in ${attempt}s: ${e.message}`);
            await sleep(attempt * 1000);
          }
        }
      }
      if (!moved) {
        // Last resort: copy+delete instead of rename. A lock that blocks the exclusive
        // access rename needs can sometimes still permit a plain read for copying —
        // worth trying before giving up and leaving the file stranded in tempDir.
        // IMPORTANT: verify the copy actually completed (matching size) before treating
        // it as successful or deleting the source — a copy interrupted by the same
        // lock partway through can silently leave a truncated/0-byte destination file
        // without throwing, which would otherwise get "confirmed" and have its real
        // source data deleted out from under it.
        try {
          console.error(`[moveFilesUp] rename still locked after ${maxAttempts} attempts, falling back to copy+delete`);
          const srcSize = fs.statSync(src).size;
          fs.copyFileSync(src, dest);
          const destSize = fs.statSync(dest).size;
          if (destSize !== srcSize) {
            try { fs.unlinkSync(dest); } catch (cleanupErr) { }
            throw new Error(`Copy fallback produced a truncated file (${destSize} of ${srcSize} bytes) — source left in place at ${src}`);
          }
          fs.unlinkSync(src);
        } catch (copyErr) {
          throw lastErr || copyErr;
        }
      }
    }
    await cleanupDir(tempDir);
  } catch (e) {
    console.error('Failed to move files up:', e);
    await cleanupDir(tempDir);
  }
}

function downloadImage(url, dest) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return downloadImage(res.headers.location, dest).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`Failed to download: ${res.statusCode}`));
      }
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(); });
      file.on('error', reject);
    }).on('error', reject);
  });
}

async function downloadCommunityImages(jsonPath, broadcast) {
  if (!fs.existsSync(jsonPath)) return;
  try {
    broadcast({ type: 'stdout', text: `\n[Post-Processing] Parsing ${path.basename(jsonPath)} for images...\n` });
    const content = fs.readFileSync(jsonPath, 'utf8');
    const posts = JSON.parse(content);
    const dir = path.dirname(jsonPath);
    const baseName = path.basename(jsonPath, '_posts.json'); // e.g. @AliasforPatreon
    let totalImages = 0;

    // Quick count
    for (const post of posts) {
      if (post.images && post.images.length > 0) totalImages += post.images.length;
    }

    if (totalImages === 0) {
      broadcast({ type: 'stdout', text: `[Post-Processing] No images found to download.\n` });
      return;
    }

    broadcast({ type: 'stdout', text: `[Post-Processing] Found ${totalImages} image(s) to download.\n` });

    let downloaded = 0;
    for (const post of posts) {
      if (!post.images || post.images.length === 0) continue;

      // Extract post ID from post_link (e.g. .../post/UgkxCFJlAS...)
      let postId = 'unknown';
      if (post.post_link) {
        const parts = post.post_link.split('/');
        postId = parts[parts.length - 1];
      }

      for (let i = 0; i < post.images.length; i++) {
        const imgUrl = post.images[i];
        const dest = path.join(dir, `${baseName}_${postId}_img_${i + 1}.jpg`);
        if (!fs.existsSync(dest)) {
          broadcast({ type: 'stdout', text: `Downloading image ${downloaded + 1}/${totalImages} (${postId})... ` });
          try {
            await downloadImage(imgUrl, dest);
            broadcast({ type: 'stdout', text: `Done.\n` });
          } catch (err) {
            broadcast({ type: 'stdout', text: `Failed (${err.message}).\n` });
          }
        } else {
          broadcast({ type: 'stdout', text: `Image ${downloaded + 1}/${totalImages} already exists, skipping.\n` });
        }
        downloaded++;
      }
    }
    broadcast({ type: 'stdout', text: `[Post-Processing] Finished downloading images.\n` });
  } catch (err) {
    broadcast({ type: 'stdout', text: `\n[Post-Processing] Error downloading images: ${err.message}\n` });
  }
}

async function prepareEnv(opts, broadcast) {
  if (opts.installFfmpeg) {
    broadcast({ type: 'stdout', text: '[prepareEnv] Ensuring FFmpeg...\n' });
    await ensureFfmpeg(opts.ffmpegVersion, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
    broadcast({ type: 'stdout', text: '[prepareEnv] FFmpeg ready.\n' });
  }
  broadcast({ type: 'stdout', text: '[prepareEnv] Ensuring yt-dlp...\n' });
  await ensureYtdlp((msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  broadcast({ type: 'stdout', text: '[prepareEnv] yt-dlp ready.\n' });
  if ((opts.bgutilUrl || opts.useDeno === 'y') && runUsesYoutube(opts)) {
    // Without this plugin yt-dlp doesn't know how to speak the bgutil PO-token
    // protocol at all, so every youtubepot-bgutilhttp/po_token extractor-arg is
    // silently ignored — see lib/ensure-bgutil-plugin.js for the full story.
    await ensureBgutilPlugin((msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  }
  if (os.platform() === 'win32') {
    ensureTreespend((msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  }
  broadcast({ type: 'stdout', text: '[prepareEnv] Environment ready.\n' });
}

function spawnRunner(exe, args, opts, broadcast) {
  if (opts && opts._isAborted) {
    if (!opts.suppressExit) broadcast({ type: 'exit', code: null });
    return null;
  }

  broadcast({ type: 'stdout', text: `Spawning: ${exe} ${args.join(' ')}\n\n` });

  try {
    if (opts.tempDir && !opts.keepTemp && !opts.resumeSaved && fs.existsSync(opts.tempDir)) { // resumeSaved: keep partial files
      try {
        const staleFiles = fs.readdirSync(opts.tempDir);
        for (const sf of staleFiles) {
          try { fs.rmSync(path.join(opts.tempDir, sf), { recursive: true, force: true }); } catch (e) {}
        }
      } catch (e) {}
    }

    if (opts.tempDir && !fs.existsSync(opts.tempDir)) {
      fs.mkdirSync(opts.tempDir, { recursive: true });
    }

    // Ensure outputDir exists to prevent spawn ENOTDIR/ENOENT
    if (opts.outputDir && !fs.existsSync(opts.outputDir)) {
      fs.mkdirSync(opts.outputDir, { recursive: true });
    }
  } catch (err) {
    broadcast({ type: 'error', text: `Failed to create directory: ${err.message}` });
    return null;
  }

  let child;
  try {
    child = spawn(exe, args, {
      cwd: opts.tempDir || opts.outputDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: opts.env || baseEnv
    });
    child.opts = opts;
  } catch (err) {
    broadcast({ type: 'error', text: `Failed to spawn process: ${err.message}` });
    return null;
  }

  activeProcs.set(child.pid, child);
  broadcast({ type: 'pid', pid: child.pid });
  if (opts && opts._isPaused) {
    pauseProcess(child.pid);
  }

  let maxDownloadedFrag = 0;
  let maxKnownFrag = 0;
  let hasMerged = false;

  const updateFragFromText = (text) => {
    if (!opts || !opts.isLivestream) return;
    const dMatches = text.matchAll(/\(frag\s+(\d+)(?:\/(\d+))?\)/gi);
    for (const m of dMatches) {
      if (m[1]) maxDownloadedFrag = Math.max(maxDownloadedFrag, parseInt(m[1], 10));
      if (m[2]) maxKnownFrag = Math.max(maxKnownFrag, parseInt(m[2], 10));
    }
    const skipMatches = text.matchAll(/(?:Skipping fragment|fragment not found;?\s*Skipping fragment)\s+(\d+)/gi);
    for (const m of skipMatches) {
      if (m[1]) maxKnownFrag = Math.max(maxKnownFrag, parseInt(m[1], 10));
    }
    const dashMatch = text.match(/\[dashsegments\]\s+Total fragments:\s+(\d+)/i);
    if (dashMatch) {
      maxKnownFrag = Math.max(maxKnownFrag, parseInt(dashMatch[1], 10));
    }
    const liveEdgeMatch = text.match(/\[live\]\s+Detected live broadcast edge:\s*~?(\d[\d,]*)/i);
    if (liveEdgeMatch) {
      maxKnownFrag = Math.max(maxKnownFrag, parseInt(liveEdgeMatch[1].replace(/,/g, ''), 10));
    }
    const isNonMediaDelete = /\.(vtt|srt|ass|lrc|sub|sbv|ttml|xml|json|webp|jpg|jpeg|png|gif|thumb)\b/i.test(text);
    if (text.includes('[Merger] Merging formats into') || (text.includes('Deleting original file') && !isNonMediaDelete)) {
      hasMerged = true;
    }
  };

  child.stdout.on('data', (data) => {
    const txt = data.toString();
    updateFragFromText(txt);
    broadcast({ type: 'stdout', text: txt });
  });
  child.stderr.on('data', (data) => {
    const txt = data.toString();
    updateFragFromText(txt);
    broadcast({ type: 'stderr', text: txt });
  });

  child.on('close', async (code) => {
    activeProcs.delete(child.pid);
    if (!child._isKilledByUser && opts.tempDir && !opts.keepTemp && !opts.suppressExit) {
      const isLiveStream = !!opts.isLivestream && (maxKnownFrag > 0 || maxDownloadedFrag > 0);
      const isCompleteLive = isLiveStream && (
        maxDownloadedFrag >= maxKnownFrag ||
        (maxKnownFrag - maxDownloadedFrag <= 3 && hasMerged)
      );

      if (isLiveStream) {
        if (isCompleteLive) {
          if (fs.existsSync(opts.tempDir) && fs.readdirSync(opts.tempDir).some(f => !f.endsWith('.part') && !f.endsWith('.ytdl'))) {
            await moveFilesUp(opts.tempDir, opts.outputDir);
          }
        } else {
          broadcast({
            type: 'stdout',
            text: `\n📁 Incomplete files retained in: ${opts.tempDir}\n`
          });
        }
      } else {
        if (code === 0 || (fs.existsSync(opts.tempDir) && fs.readdirSync(opts.tempDir).some(f => !f.endsWith('.part') && !f.endsWith('.ytdl')))) {
          await moveFilesUp(opts.tempDir, opts.outputDir);
        }
      }
    }
    if (!opts.suppressExit || child._isKilledByUser) {
      broadcast({ type: 'exit', code: child._isKilledByUser ? null : code });
    }
  });

  child.on('error', (err) => {
    broadcast({ type: 'error', text: err.message });
  });

  return child;
}

function detectLiveStreamEdge(url) {
  return new Promise((resolve) => {
    try {
      if (!url || (!url.includes('youtube.com') && !url.includes('youtu.be'))) return resolve(null);
      const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, timeout: 4000 }, (res) => {
        let data = '';
        res.on('data', chunk => {
          data += chunk;
          if (data.length > 500000) res.destroy();
        });
        res.on('close', () => {
          const startMatch = data.match(/"startTimestamp":"([^"]+)"/);
          if (startMatch && startMatch[1]) {
            const startTime = new Date(startMatch[1]).getTime();
            const elapsedSec = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
            const estimatedFrags = Math.floor(elapsedSec / 2.0);
            return resolve({ elapsedSec, estimatedFrags });
          }
          resolve(null);
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    } catch (_) {
      resolve(null);
    }
  });
}

// 1. YouTube Live Stream Archiver
async function runLivestream(opts, broadcast) {
  opts.url = sanitizeStreamUrl(opts.url);
  opts.isLivestream = true;
  await prepareEnv(opts, broadcast);
  if (opts && opts._isAborted) {
    broadcast({ type: 'exit', code: null });
    return;
  }
  opts.tempDir = path.join(opts.outputDir, getFolderName(opts.url));

  detectLiveStreamEdge(opts.url).then(info => {
    if (info && info.estimatedFrags > 0) {
      const h = Math.floor(info.elapsedSec / 3600).toString().padStart(2, '0');
      const m = Math.floor((info.elapsedSec % 3600) / 60).toString().padStart(2, '0');
      const s = Math.floor(info.elapsedSec % 60).toString().padStart(2, '0');
      broadcast({
        type: 'stdout',
        text: `[live] Detected live broadcast edge: ~${info.estimatedFrags.toLocaleString()} fragments (stream elapsed: ${h}:${m}:${s})\n`
      });
    }
  }).catch(() => {});

  const engine = opts.engine || 'auto';
  const isTwitch = opts.url.includes('twitch.tv');
  const isHls = opts.url.includes('.m3u8') || opts.url.includes('kinescopecdn.net');
  const isYouTube = opts.url.includes('youtube.com') || opts.url.includes('youtu.be');
  const isKick = opts.url.includes('kick.com');
  const useStreamlink = engine === 'streamlink' || (engine === 'auto' && (isTwitch || (!isYouTube && isHls)));

  if (useStreamlink) {
    try {
      await ensureStreamlink(opts.autoStreamlink !== 'false' && opts.autoStreamlink !== false, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
    } catch (e) {
      broadcast({ type: 'exit', code: 1 });
      return;
    }
    const args = [];

    // A/V Sync & Timestamp Drift elimination on long recordings
    if (opts.lsSyncFix !== false && opts.lsSyncFix !== 'false') {
      args.push('--ffmpeg-copyts', '--ffmpeg-start-at-zero');
    }

    // Modern Twitch Codecs (AV1, HEVC, H264)
    if (isTwitch) {
      if (opts.lsTwitchCodecs !== false && opts.lsTwitchCodecs !== 'false') {
        args.push('--twitch-supported-codecs', 'h264,h265,av1');
      }
      if (opts.twitchLowLatency === true || opts.twitchLowLatency === 'true' || opts.twitchLowLatency === 'y') {
        args.push('--twitch-low-latency');
      }
    }

    if (opts.twitchToken) {
      args.push('--twitch-api-header', `Authorization=OAuth ${opts.twitchToken}`);
    }

    // Smart DVR: if fromStart is requested, pass --hls-live-restart so Streamlink rewinds to the beginning of the available buffer
    if (opts.fromStart === 'y' || opts.fromStart === true || opts.fromStart === 'true') {
      args.push('--hls-live-restart');
    }

    if (opts.hlsLiveEdge) {
      args.push('--hls-live-edge', String(opts.hlsLiveEdge));
    }
    if (opts.streamDuration) {
      args.push('--stream-segmented-duration', String(opts.streamDuration));
    }
    if (opts.proxy) {
      args.push('--http-proxy', opts.proxy);
    }
    if (opts.ignoreSsl === true || opts.ignoreSsl === 'true' || opts.ignoreSsl === 'y') {
      args.push('--http-no-ssl-verify');
    }

    if (opts.waitForLive) {
      args.push('--retry-streams', '30');
      broadcast({ type: 'stdout', text: 'Waiting for the stream to go live (checking every 30 seconds; Stop to give up)...\n' });
    }

    // Force progress updates so Streamlink prints real-time written MB and speeds in non-TTY spawns
    args.push('--progress', 'force');

    args.push(opts.url);

    let quality = 'best';
    if (opts.format && (opts.format.includes('2160') || opts.format.includes('4k'))) {
      quality = '4k,2160p60,2160p,1440p60,1440p,1080p60,1080p,720p60,720p,best';
    } else if (opts.format && opts.format.includes('1440')) {
      quality = '1440p60,1440p,1080p60,1080p,720p60,720p,best';
    } else if (opts.format && opts.format.includes('1080')) {
      quality = '1080p60,1080p,720p60,720p,best';
    } else if (opts.format && opts.format.includes('720')) {
      quality = '720p60,720p,best';
    } else if (opts.format && opts.format.includes('480')) {
      quality = '480p,best';
    } else if (opts.format && opts.format.includes('360')) {
      quality = '360p,best';
    } else if (opts.format && (opts.format.includes('audio_only') || (opts.format.includes('audio') && !opts.format.includes('video')))) {
      quality = 'audio_only,audio';
    }

    args.push(quality);

    let ext = opts.container || 'mp4';
    const isChannelUrl = isTwitch && !opts.url.includes('.m3u8');
    const outPattern = isChannelUrl ? '{author} - {time:%Y%m%d_%H%M%S}' : 'stream_{time:%Y%m%d_%H%M%S}';
    args.push('-o', `${outPattern}.${ext}`);

    spawnRunner(getStreamlinkPath(), args, opts, broadcast);
  } else {
    const ytDlp = getYtdlpPath();
    const ffmpegPath = getFfmpegPath();
    const args = [
      opts.url,
      '-f', opts.format,
      '--merge-output-format', opts.container || 'mp4',
      '--ffmpeg-location', ffmpegPath,
      '--postprocessor-args', 'ffmpeg_i:-hwaccel auto',
    ];
    const hasCookies = !!(opts.cookiesPath && fs.existsSync(opts.cookiesPath));
    if (hasCookies) args.push('--cookies', opts.cookiesPath);
    if (hasCookies && isYouTube) {
      // See the matching comment in runYtdlp: with cookies, several YouTube player
      // clients require a GVS PO Token our bgutil provider doesn't supply, so yt-dlp
      // drops the high-res formats instead of just trying them.
      args.push('--extractor-args', 'youtube:formats=missing_pot');
    }

    // Smart DVR: yt-dlp ONLY supports --live-from-start on YouTube and Kick.
    // Calling it on arbitrary M3U8 or other sites crashes yt-dlp.
    if ((opts.fromStart === 'y' || opts.fromStart === true || opts.fromStart === 'true') && (isYouTube || isKick)) {
      args.push('--live-from-start');
    }

    if (opts.waitForLive) args.push('--wait-for-video', '30');

    if (opts.concurrent) args.push('--concurrent-fragments', opts.concurrent);

    if (opts.url.includes('twitch.tv') && opts.twitchToken) {
      args.push('--add-header', `Authorization: OAuth ${opts.twitchToken}`);
    }

    if (opts.ignoreSsl === true || opts.ignoreSsl === 'true' || opts.ignoreSsl === 'y') {
      args.push('--no-check-certificate');
    }
    if (opts.proxy) {
      args.push('--proxy', opts.proxy);
    }

    // "youtube:po_token=pot:bgutil" (script mode, no server) used to be pushed here when
    // no URL was set, but it's not valid po_token syntax and yt-dlp just warns and ignores
    // it — a working PO Token needs an actual bgutil-http server (see ensure-bgutil-plugin.js).
    if (opts.bgutilUrl) {
      args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${opts.bgutilUrl}`);
    }

    spawnRunner(ytDlp, args, opts, broadcast);
  }
}

async function interceptYtdlpAutoRepair(opts, broadcast) {
  if (!opts.autoRepair) return false;
  if (!opts.url.includes('twitch.tv')) return false;

  broadcast({ type: 'stdout', text: `\n▶ [Auto-Repair] Twitch VOD detected. Initializing Slicing Orchestrator...\n` });

  const { spawn } = require('child_process');
  const path = require('path');
  const fs = require('fs');
  const https = require('https');
  const ytDlp = getYtdlpPath();
  const ffmpeg = getFfmpegPath();

  // 1. Fetch metadata & dump JSON
  broadcast({ type: 'stdout', text: `▶ [Auto-Repair] Fetching metadata and M3U8 URL...\n` });
  const infoArgs = [opts.url, '--dump-json', '--skip-download'];

  if (opts.embedSubs || opts.dlSubs) infoArgs.push('--write-subs', '--write-auto-subs');
  if (opts.embedThumb || opts.dlThumb) infoArgs.push('--write-thumbnail');
  if (opts.embedMetadata) infoArgs.push('--write-info-json');
  if (opts.cookiesPath && fs.existsSync(opts.cookiesPath)) infoArgs.push('--cookies', opts.cookiesPath);
  if (opts.extraArgs) infoArgs.push(...opts.extraArgs);

  const workDir = path.join(opts.outputDir || process.cwd(), '.temp_repair_' + (opts.url.match(/\d+/) || [Date.now()])[0]);
  fs.mkdirSync(workDir, { recursive: true });

  let jsonOutput = '';
  const infoCode = await new Promise((resolve) => {
    const child = spawn(ytDlp, infoArgs, { cwd: workDir });
    child.stdout.on('data', d => jsonOutput += d.toString());
    child.stderr.on('data', d => broadcast({ type: 'stderr', text: d.toString() }));
    child.on('close', resolve);
  });

  if (infoCode !== 0) {
    broadcast({ type: 'stderr', text: `\n▶ [Auto-Repair] Failed to fetch metadata (code ${infoCode}). Aborting.\n` });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: infoCode });
    return true;
  }

  let info;
  try {
    const lines = jsonOutput.trim().split('\n');
    info = JSON.parse(lines[lines.length - 1]);
  } catch (e) {
    broadcast({ type: 'stderr', text: `\n▶ [Auto-Repair] Failed to parse yt-dlp JSON. Aborting.\n` });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: 1 });
    return true;
  }

  let m3u8Url = info.url || info.manifest_url;
  if (!m3u8Url || !m3u8Url.includes('.m3u8')) {
    broadcast({ type: 'stderr', text: `\n▶ [Auto-Repair] Could not extract M3U8 URL. Aborting.\n` });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: 1 });
    return true;
  }

  // Find exact base filename
  let baseName = info._filename ? info._filename.replace(/\.[^.]+$/, '') : `${info.title} [${info.id}]`;
  let baseNamePrefix = path.basename(baseName);

  // Stop Button Mock Process
  const mockPid = -(Math.floor(Math.random() * 100000) + 1000);
  const mockProc = { _isKilledByUser: false };
  activeProcs.set(mockPid, mockProc);
  broadcast({ type: 'pid', pid: mockPid });

  // 2. Fetch & Slice M3U8
  broadcast({ type: 'stdout', text: `▶ [Auto-Repair] Fetching raw M3U8 manifest...\n` });
  let manifest;
  try {
    ({ text: manifest, url: m3u8Url } = await fetchText(m3u8Url));
  } catch (e) {
    broadcast({ type: 'stderr', text: `\n▶ [Auto-Repair] Failed to fetch M3U8: ${e.message}\n` });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: 1 });
    return true;
  }

  // 2. Parse M3U8 for Fragments & Rewrite to Local
  const rawLines = manifest.split('\n');
  const chunkUrls = [];
  const localM3u8Lines = [];
  let globalIndex = 0;

  for (const line of rawLines) {
    if (line.startsWith('#EXT-X-MAP')) {
      const match = line.match(/URI="([^"]+)"/);
      if (match) {
        let u = match[1];
        if (!u.startsWith('http')) {
          const baseUrl = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
          u = baseUrl + u;
        }
        chunkUrls.push(u);
        localM3u8Lines.push(line.replace(match[1], `chunk_${String(globalIndex).padStart(5, '0')}.mp4`));
        globalIndex++;
      } else {
        localM3u8Lines.push(line);
      }
    } else if (line.match(/^[0-9a-zA-Z\-_]+(\.mp4|\.ts)/) && !line.startsWith('http')) {
      const baseUrl = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
      chunkUrls.push(baseUrl + line.trim());
      localM3u8Lines.push(`chunk_${String(globalIndex).padStart(5, '0')}.mp4`);
      globalIndex++;
    } else if (line.startsWith('http')) {
      chunkUrls.push(line.trim());
      localM3u8Lines.push(`chunk_${String(globalIndex).padStart(5, '0')}.mp4`);
      globalIndex++;
    } else {
      localM3u8Lines.push(line);
    }
  }

  const localM3u8Path = path.join(workDir, 'local.m3u8');
  fs.writeFileSync(localM3u8Path, localM3u8Lines.join('\n'));

  broadcast({ type: 'stdout', text: `▶ [Auto-Repair] Found ${chunkUrls.length} fragments in stream.\n` });
  broadcast({ type: 'stdout', text: `▶ [Auto-Repair] Downloading fragments at Native Speed (15x Concurrency)...\n` });

  const chunkFiles = [];
  let downloadedCount = 0;
  let lastPercent = -1;
  const total = chunkUrls.length;

  const activeStreams = new Set();
  const http = require('http');

  const downloadChunk = (url, dest) => fetchToFile(url, dest, { stopped: () => mockProc._isKilledByUser || mockProc._failed });

  const executing = new Set();
  const concurrency = 15;

  for (let i = 0; i < chunkUrls.length; i++) {
    const url = chunkUrls[i];
    const dest = path.join(workDir, `chunk_${String(i).padStart(5, '0')}.mp4`);
    chunkFiles.push(dest);

    if (mockProc._isKilledByUser) {
      throw new Error('Stopped by user');
    }

    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
      downloadedCount++;
      continue;
    }

    const p = downloadChunk(url, dest).then(() => {
      executing.delete(p);
      downloadedCount++;
      const percent = ((downloadedCount / total) * 100).toFixed(1);
      if (percent !== lastPercent) {
        broadcast({ type: 'stdout', text: `\r[download]  ${percent}% (Native Repair: ${downloadedCount}/${total} fragments)` });
        lastPercent = percent;
      }
    }).catch(err => {
      broadcast({ type: 'stderr', text: `\n▶ [Auto-Repair] Failed to download chunk ${i}: ${err.message}\n` });
      throw err;
    });

    p.catch(() => {});
    executing.add(p);

    if (executing.size >= concurrency) {
      await Promise.race(executing);
    }
  }

  if (mockProc._isKilledByUser) throw new Error('Stopped by user');

  await Promise.all(executing);
  broadcast({ type: 'stdout', text: '\n▶ [Auto-Repair] All fragments downloaded successfully.\n' });

  // 4. Remux & Finalize
  broadcast({ type: 'stdout', text: `▶ [Auto-Repair] Remuxing fragments and finalizing file...\n` });

  let finalOut;
  if (info._filename) {
    finalOut = path.resolve(opts.outputDir || process.cwd(), info._filename.replace(/\.[^.]+$/, '.mp4'));
  } else {
    finalOut = path.join(opts.outputDir || process.cwd(), `${baseNamePrefix}.mp4`);
  }
  fs.mkdirSync(path.dirname(finalOut), { recursive: true });

  let cArgs = ['-y', '-hwaccel', 'auto', '-allowed_extensions', 'ALL', '-i', localM3u8Path];

  const baseFilePrefix = info._filename ? path.join(workDir, info._filename.replace(/\.[^.]+$/, '')) : path.join(workDir, baseNamePrefix);
  const thumbFile = ['.jpg', '.webp', '.png'].map(ext => baseFilePrefix + ext).find(f => fs.existsSync(f));
  const subFiles = ['.vtt', '.srt'].map(ext => baseFilePrefix + ext).filter(f => fs.existsSync(f));
  const jsonFile = fs.existsSync(baseFilePrefix + '.info.json') ? baseFilePrefix + '.info.json' : null;

  let hasThumb = opts.embedThumb && thumbFile;
  let hasSub = opts.embedSubs && subFiles.length > 0;

  if (hasThumb) cArgs.push('-i', thumbFile);
  if (hasSub) subFiles.forEach(sub => cArgs.push('-i', sub));

  cArgs.push('-c', 'copy');

  if (hasSub) cArgs.push('-c:s', 'mov_text');

  cArgs.push('-map', '0');
  let mapIdx = 1;
  if (hasThumb) {
    cArgs.push('-map', `${mapIdx++}`, '-disposition:v:1', 'attached_pic');
  }
  if (hasSub) {
    subFiles.forEach(() => cArgs.push('-map', `${mapIdx++}`));
  }

  if (opts.embedMetadata && info.title) {
    cArgs.push('-metadata', `title=${info.title}`);
  }

  cArgs.push(finalOut);

  let mCode = 1;
  try {
    mCode = await new Promise(resolve => {
      const child = spawnRunner(ffmpeg, cArgs, { ...opts, suppressExit: true, cwd: workDir }, broadcast);
      if (!child) resolve(1);
      else child.on('close', resolve);
    });
    if (mCode !== 0) throw new Error('FFmpeg remux failed.');

    // Save requested metadata files out of workDir before cleanup
    if (opts.dlThumb && thumbFile) {
      const dest = path.resolve(opts.outputDir || process.cwd(), path.relative(workDir, thumbFile));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(thumbFile, dest);
    }
    if (opts.dlSubs) {
      subFiles.forEach(sub => {
        const dest = path.resolve(opts.outputDir || process.cwd(), path.relative(workDir, sub));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(sub, dest);
      });
    }
    if (opts.keepTemp && jsonFile) {
      const dest = path.resolve(opts.outputDir || process.cwd(), path.relative(workDir, jsonFile));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(jsonFile, dest);
    }

    broadcast({ type: 'stdout', text: `\n▶ [Auto-Repair] Successfully saved to ${finalOut}\n` });
  } catch (e) {
    mockProc._failed = true;
    if (e.message !== 'Stopped by user') {
      broadcast({ type: 'stderr', text: `\n▶ [Auto-Repair] Remuxing failed: ${e.message}\n` });
    }
  } finally {
    for (const stream of activeStreams) {
      try { stream.destroy(); } catch (e) { }
    }
    try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { console.error(e); }
  }

  if (!opts.suppressExit) broadcast({ type: 'exit', code: mCode === 0 ? 0 : null });
  return true;
}

async function smartCutClip(targetFile, finalDest, clipDuration, broadcast) {
  const ffmpeg = getFfmpegPath();
  const workDir = path.dirname(targetFile);

  let wasKilled = false;
  async function runFfmpeg(stepArgs) {
    const proc = spawn(ffmpeg, stepArgs, { cwd: workDir });
    activeProcs.set(proc.pid, proc);
    broadcast({ type: 'pid', pid: proc.pid });
    proc.stderr.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));
    proc.stdout.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));
    const stepCode = await new Promise((resolve) => {
      proc.on('close', (c) => {
        if (proc._isKilledByUser) wasKilled = true;
        resolve(c);
      });
    });
    activeProcs.delete(proc.pid);
    return stepCode;
  }

  broadcast({ type: 'stdout', text: `\n▶ [Smart-Cut] Losslessly remuxing clip, stripping ghost chapters & container tags...\n` });

  // Direct lossless stream copy that removes 47h ghost chapters and data tracks in 1 single pass
  const remuxArgs = [
    '-y',
    '-fflags', '+genpts+discardcorrupt',
    '-i', targetFile,
    '-map', '0:v:0', '-map', '0:a?',
    '-c', 'copy',
    '-map_chapters', '-1'
  ];
  if (clipDuration > 0) remuxArgs.push('-t', String(clipDuration));
  remuxArgs.push(finalDest);

  const code = await runFfmpeg(remuxArgs);
  if (wasKilled) {
    try { if (fs.existsSync(finalDest)) fs.unlinkSync(finalDest); } catch (e) { }
    broadcast({ type: 'stdout', text: `\n⏹ [Smart-Cut] Process stopped by user.\n` });
    return -1;
  }

  if (code === 0 && fs.existsSync(finalDest) && fs.statSync(finalDest).size > 1000) {
    broadcast({ type: 'stdout', text: `✔ [Smart-Cut] Complete! Output saved to: ${finalDest}\n` });
  } else {
    broadcast({ type: 'stderr', text: `⚠ [Smart-Cut] Remux returned code ${code}, moving original file.\n` });
    try { fs.copyFileSync(targetFile, finalDest); } catch (e) { }
  }
  return code;
}

async function fetchHttpText(url) {
  return (await fetchText(url)).text;
}

async function downloadHlsClip(opts, broadcast) {
  await prepareEnv(opts, broadcast);
  const ytDlp = getYtdlpPath();
  const ffmpeg = getFfmpegPath();

  broadcast({ type: 'stdout', text: `\n▶ [HLS-Native] Resolving direct stream playlist for ${opts.url}...\n` });

  // 1. Fetch JSON metadata / direct m3u8 URL from yt-dlp
  let infoJson = null;
  try {
    const metaArgs = ['--dump-single-json', '--no-warnings', opts.url];
    if (opts.cookiesPath && fs.existsSync(opts.cookiesPath)) metaArgs.push('--cookies', opts.cookiesPath);
    const metaRes = await new Promise((resolve) => {
      const proc = spawn(ytDlp, metaArgs);
      let out = '';
      proc.stdout.on('data', d => out += d);
      proc.on('close', () => {
        try { resolve(JSON.parse(out)); } catch (e) { resolve(null); }
      });
    });
    infoJson = metaRes;
  } catch (e) { }

  let m3u8Url = infoJson?.url;
  if (!m3u8Url) {
    const gArgs = ['-g', opts.url];
    if (opts.cookiesPath && fs.existsSync(opts.cookiesPath)) gArgs.push('--cookies', opts.cookiesPath);
    const gRes = require('child_process').spawnSync(ytDlp, gArgs, { encoding: 'utf8' });
    m3u8Url = gRes.stdout ? gRes.stdout.trim().split(/\r?\n/)[0] : null;
  }

  if (!m3u8Url || !m3u8Url.includes('.m3u8')) {
    broadcast({ type: 'stderr', text: `⚠ [HLS-Native] Could not resolve m3u8 URL. Falling back to standard runner.\n` });
    return false;
  }

  // 2. Fetch the m3u8 text
  broadcast({ type: 'stdout', text: `▶ [HLS-Native] Parsing HLS segment manifest in memory...\n` });
  let m3u8Text = '';
  try {
    m3u8Text = await fetchHttpText(m3u8Url);
  } catch (e) {
    broadcast({ type: 'stderr', text: `⚠ [HLS-Native] Failed to fetch playlist: ${e.message}\n` });
    return false;
  }

  // If master playlist, pick best variant
  if (m3u8Text.includes('#EXT-X-STREAM-INF')) {
    const lines = m3u8Text.split(/\r?\n/);
    let variantUrl = null;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF') && i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim();
        if (nextLine && !nextLine.startsWith('#')) {
          const base = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
          variantUrl = nextLine.startsWith('http') ? nextLine : base + nextLine;
          break;
        }
      }
    }
    if (variantUrl) {
      m3u8Url = variantUrl;
      m3u8Text = await fetchHttpText(m3u8Url);
    }
  }

  // 3. Parse segments and calculate exact cumulative timestamps
  const baseUrl = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
  const lines = m3u8Text.split(/\r?\n/);
  const segments = [];
  let currentTime = 0;
  let currentDuration = 10;
  let currentInitMap = null;
  let pendingDiscontinuity = false;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch) {
        const rawUri = uriMatch[1];
        const fullUri = rawUri.startsWith('http') ? rawUri : baseUrl + rawUri;
        currentInitMap = line.replace(`URI="${rawUri}"`, `URI="${fullUri}"`);
      } else {
        currentInitMap = line;
      }
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      pendingDiscontinuity = true;
    } else if (line.startsWith('#EXTINF:')) {
      const durStr = line.substring(8).split(',')[0].trim();
      currentDuration = parseFloat(durStr) || 10;
    } else if (line && !line.startsWith('#')) {
      const fullUrl = line.startsWith('http') ? line : baseUrl + line;
      segments.push({
        url: fullUrl,
        duration: currentDuration,
        startTime: currentTime,
        endTime: currentTime + currentDuration,
        initMap: currentInitMap,
        discontinuity: pendingDiscontinuity
      });
      pendingDiscontinuity = false;
      currentTime += currentDuration;
    }
  }

  if (segments.length === 0) {
    broadcast({ type: 'stderr', text: `⚠ [HLS-Native] No media segments found in playlist.\n` });
    return false;
  }

  const startSec = opts.startTime ? hmsToSecs(opts.startTime) : 0;
  const endSec = opts.endTime ? hmsToSecs(opts.endTime, true) : currentTime;
  const clipDuration = (endSec > startSec) ? (endSec - startSec) : 0;

  // Filter exact segments needed
  const slicedSegs = segments.filter(s => s.endTime >= startSec && s.startTime <= endSec);
  if (slicedSegs.length === 0) {
    broadcast({ type: 'stderr', text: `⚠ [HLS-Native] No segments match the requested time range.\n` });
    return false;
  }

  const leadOffset = Math.max(0, startSec - slicedSegs[0].startTime);

  broadcast({
    type: 'stdout',
    text: `✔ [HLS-Native] Sliced ${slicedSegs.length} chunks (${(slicedSegs.reduce((a, b) => a + b.duration, 0) / 3600).toFixed(2)} hrs). Lead offset: ${leadOffset.toFixed(2)}s\n`
  });

  // 4. Download sliced chunks and init maps locally with concurrent workers
  const outDir = opts.outputDir || process.cwd();
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // Sweep any old interrupted temp directories
  await sweepStaleTempFolders(outDir);

  const startTag = opts.startTime ? opts.startTime.replace(/:/g, '.') : '0';
  const endTag = opts.endTime ? opts.endTime.replace(/:/g, '.') : 'end';
  const cleanTitle = (infoJson?.title || 'video').replace(/[/\\?%*:|"<>]/g, '_').trim();
  const finalFilename = `${cleanTitle} [${infoJson?.id || 'clip'}] [${startTag}-${endTag}].mp4`;
  const finalDest = path.join(outDir, finalFilename);

  const workDir = path.join(outDir, `.temp_hls_${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  // Map and prepare all download targets
  const downloadTasks = [];
  const initMapReplacements = new Map();
  let initMapCounter = 0;

  for (const s of slicedSegs) {
    if (s.initMap && !initMapReplacements.has(s.initMap)) {
      const uriMatch = s.initMap.match(/URI="([^"]+)"/i);
      if (uriMatch) {
        const fullUri = uriMatch[1];
        const localInitName = `init_${initMapCounter++}.mp4`;
        const localInitPath = path.join(workDir, localInitName);
        downloadTasks.push({ url: fullUri, dest: localInitPath });
        initMapReplacements.set(s.initMap, s.initMap.replace(`URI="${fullUri}"`, `URI="${localInitName}"`));
      }
    }
  }

  for (let idx = 0; idx < slicedSegs.length; idx++) {
    const s = slicedSegs[idx];
    const isTs = s.url.includes('.ts');
    const localChunkName = `chunk_${String(idx).padStart(5, '0')}${isTs ? '.ts' : '.mp4'}`;
    const localChunkPath = path.join(workDir, localChunkName);
    s.localChunkName = localChunkName;
    downloadTasks.push({ url: s.url, dest: localChunkPath });
  }

  // Thumbnail handling for embed / download
  let thumbPath = null;
  const thumbUrl = infoJson?.thumbnail || infoJson?.thumbnails?.[infoJson.thumbnails.length - 1]?.url;
  if ((opts.embedThumb || opts.dlThumb) && thumbUrl) {
    const extMatch = thumbUrl.match(/\.(jpg|jpeg|png|webp)/i);
    const thumbExt = extMatch ? `.${extMatch[1].toLowerCase()}` : '.jpg';
    thumbPath = path.join(workDir, `thumb${thumbExt}`);
    downloadTasks.push({ url: thumbUrl, dest: thumbPath });
  }

  // Construct local sliced manifest pointing to downloaded files
  const hasInitMaps = slicedSegs.some(s => !!s.initMap);
  const hlsVersion = hasInitMaps ? '6' : '3';
  let customM3u8 = `#EXTM3U\n#EXT-X-VERSION:${hlsVersion}\n#EXT-X-TARGETDURATION:15\n`;
  let lastInitMap = null;

  for (let idx = 0; idx < slicedSegs.length; idx++) {
    const s = slicedSegs[idx];
    if (s.initMap && s.initMap !== lastInitMap) {
      const replacedMap = initMapReplacements.get(s.initMap) || s.initMap;
      customM3u8 += `${replacedMap}\n`;
      lastInitMap = s.initMap;
    }
    if (s.discontinuity && idx > 0) {
      customM3u8 += `#EXT-X-DISCONTINUITY\n`;
    }
    customM3u8 += `#EXTINF:${s.duration.toFixed(3)},\n${s.localChunkName}\n`;
  }
  customM3u8 += '#EXT-X-ENDLIST\n';

  const manifestPath = path.join(workDir, 'local.m3u8');
  fs.writeFileSync(manifestPath, customM3u8, 'utf8');

  // Concurrent downloader
  broadcast({ type: 'stdout', text: `▶ [HLS-Native] Downloading ${downloadTasks.length} fragments at native speed (15x concurrency)...\n` });

  const mockPid = -(Math.floor(Math.random() * 100000) + 1000);
  const mockProc = { _isKilledByUser: false };
  activeProcs.set(mockPid, mockProc);
  broadcast({ type: 'pid', pid: mockPid });

  const http = require('http');
  const https = require('https');

  const fetchChunk = (url, dest) => fetchToFile(url, dest, { stopped: () => mockProc._isKilledByUser || mockProc._failed });

  const executing = new Set();
  const concurrency = 15;
  let downloadedCount = 0;
  let lastPercent = -1;
  const total = downloadTasks.length;

  try {
    for (const task of downloadTasks) {
      if (mockProc._isKilledByUser) throw new Error('Stopped by user');
      if (fs.existsSync(task.dest) && fs.statSync(task.dest).size > 0) {
        downloadedCount++;
        continue;
      }
      const p = fetchChunk(task.url, task.dest).then(() => {
        executing.delete(p);
        downloadedCount++;
        const percent = ((downloadedCount / total) * 100).toFixed(1);
        if (percent !== lastPercent) {
          broadcast({ type: 'stdout', text: `\r[download] ${percent}% (${downloadedCount}/${total} fragments)` });
          lastPercent = percent;
        }
      });
      p.catch(() => {});
      executing.add(p);
      if (executing.size >= concurrency) {
        await Promise.race(executing);
      }
    }
    await Promise.all(executing);
  } catch (err) {
    mockProc._failed = true;
    activeProcs.delete(mockPid);
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { }
    if (mockProc._isKilledByUser) {
      broadcast({ type: 'stdout', text: `\n⏹ [HLS-Native] Process stopped by user.\n` });
      if (!opts.suppressExit) broadcast({ type: 'exit', code: null });
      return true;
    }
    broadcast({ type: 'stderr', text: `\n⚠ [HLS-Native] Fragment download error: ${err.message}. Falling back.\n` });
    return false;
  }
  activeProcs.delete(mockPid);

  broadcast({ type: 'stdout', text: `\n▶ [HLS-Native] All fragments downloaded. Remuxing to MP4...\n` });

  // 5. Spawn FFmpeg to remux local fragments cleanly
  const ffmpegArgs = [
    '-y',
    '-allowed_extensions', 'ALL',
    '-protocol_whitelist', 'file,crypto,data',
    '-fflags', '+genpts+discardcorrupt+igndts'
  ];
  if (leadOffset > 0.05) {
    ffmpegArgs.push('-ss', String(leadOffset));
  }
  ffmpegArgs.push('-i', manifestPath);

  let hasValidThumb = false;
  if (opts.embedThumb && thumbPath && fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) {
    hasValidThumb = true;
    ffmpegArgs.push('-i', thumbPath);
  }

  if (clipDuration > 0) {
    ffmpegArgs.push('-t', String(clipDuration));
  }

  ffmpegArgs.push('-c', 'copy');
  ffmpegArgs.push('-map', '0:v:0', '-map', '0:a:0?');

  if (hasValidThumb) {
    ffmpegArgs.push('-map', '1:v:0', '-c:v:1', 'mjpeg', '-disposition:v:1', 'attached_pic');
  }

  // Embed Metadata Tags
  if (!opts.skipDownload) {
    if (infoJson?.title) {
      ffmpegArgs.push('-metadata', `title=${infoJson.title}`);
    }
    const artist = infoJson?.uploader || infoJson?.channel || infoJson?.uploader_id;
    if (artist) {
      ffmpegArgs.push('-metadata', `artist=${artist}`);
      ffmpegArgs.push('-metadata', `album_artist=${artist}`);
    }
    const dateStr = infoJson?.upload_date || (infoJson?.timestamp ? new Date(infoJson.timestamp * 1000).toISOString().split('T')[0] : null);
    if (dateStr) {
      ffmpegArgs.push('-metadata', `date=${dateStr}`);
      ffmpegArgs.push('-metadata', `year=${dateStr.substring(0, 4)}`);
    }
    if (infoJson?.description) {
      ffmpegArgs.push('-metadata', `description=${infoJson.description}`);
      ffmpegArgs.push('-metadata', `comment=${infoJson.description}`);
    } else if (opts.url) {
      ffmpegArgs.push('-metadata', `comment=${opts.url}`);
    }
  }

  ffmpegArgs.push(
    '-avoid_negative_ts', 'make_zero',
    finalDest
  );

  let wasKilled = false;
  const code = await new Promise((resolve) => {
    const proc = spawn(ffmpeg, ffmpegArgs, { cwd: outDir });
    activeProcs.set(proc.pid, proc);
    broadcast({ type: 'pid', pid: proc.pid });
    proc.stderr.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));
    proc.stdout.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));
    proc.on('close', (c) => {
      if (proc._isKilledByUser) wasKilled = true;
      activeProcs.delete(proc.pid);
      resolve(c);
    });
  });

  // Save sidecar files if requested
  if (code === 0 && !wasKilled) {
    if (opts.dlThumb && thumbPath && fs.existsSync(thumbPath)) {
      const destThumb = path.join(outDir, `${cleanTitle}${path.extname(thumbPath)}`);
      try { fs.copyFileSync(thumbPath, destThumb); } catch (_) {}
    }
    if (opts.dlTitle && infoJson?.title) {
      try { fs.writeFileSync(path.join(outDir, `${cleanTitle}.title.txt`), infoJson.title, 'utf8'); } catch (_) {}
    }
    if (opts.dlDesc && infoJson?.description) {
      try { fs.writeFileSync(path.join(outDir, `${cleanTitle}.description`), infoJson.description, 'utf8'); } catch (_) {}
    }
    if (opts.dlComments) {
      try { fs.writeFileSync(path.join(outDir, `${cleanTitle}.info.json`), JSON.stringify(infoJson, null, 2), 'utf8'); } catch (_) {}
    }
  }

  // Cleanup temp files
  await cleanupDir(workDir);
  await sweepStaleTempFolders(outDir);

  const folderName = getFolderName(opts.url);
  if (folderName) {
    const extraTempDir = path.join(outDir, folderName);
    if (fs.existsSync(extraTempDir)) {
      await cleanupDir(extraTempDir);
    }
  }

  if (wasKilled) {
    try { if (fs.existsSync(finalDest)) fs.unlinkSync(finalDest); } catch (e) { }
    broadcast({ type: 'stdout', text: `\n⏹ [HLS-Native] Process stopped by user.\n` });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: null });
    return true;
  }

  if (code === 0 && fs.existsSync(finalDest) && fs.statSync(finalDest).size > 1000) {
    broadcast({ type: 'stdout', text: `\n✔ [HLS-Native] Clip successfully downloaded and saved to: ${finalDest}\n` });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: 0 });
    return true;
  }
  return false;
}

// 2. yt-dlp Single
// Twitch withholds the playback token for restricted (e.g. subscriber-only) VODs, and for VODs that are still
// too new (a stream that is live or only just ended). Older yt-dlp said so in words; yt-dlp 2026.08+ crashes with
// a NoneType error from its twitch extractor instead. Callers only act on this for Twitch VOD URLs, so the same
// crash text from another site is never mistaken for it.
const TWITCH_NO_TOKEN_HINT = 'ℹ Twitch did not give out a playback token for this VOD. Common reasons: the VOD is still too new (the stream is live or only just ended — try again in a little while), or it is restricted (for example subscriber-only; cookies from an account that can watch it may help).\n';
// YouTube answering 403 / a bot check is what an out-of-date yt-dlp looks like: update it and try once more.
const YT_BLOCKED_RE = /HTTP Error 403|Sign in to confirm you.re not a bot|unable to download video data/i;
const isYoutubeUrl = (u) => /(?:youtube\.com|youtu\.be)/i.test(String(u || ''));
// A non-default YouTube player client (e.g. Web Creator) can get 403 on the media itself while the default client
// works with the same cookies. Returns the extra args without the player_client pair, or null if there was none.
function withoutPlayerClient(extraArgs) {
  if (!Array.isArray(extraArgs)) return null;
  const out = [];
  for (let i = 0; i < extraArgs.length; i++) {
    if (extraArgs[i] === '--extractor-args' && /^youtube:player_client=/.test(String(extraArgs[i + 1] || ''))) { i++; continue; }
    out.push(extraArgs[i]);
  }
  return out.length === extraArgs.length ? null : out;
}

async function updateYtdlpAfterBlock(broadcast) {
  broadcast({ type: 'stdout', text: '\n▶ YouTube refused the download (HTTP 403 / bot check). Checking for a newer yt-dlp...\n' });
  let updated = null;
  try { updated = await require('./auto-update-tools').updateYtdlpNow(() => {}, () => {}); } catch (_) { }
  broadcast({ type: 'stdout', text: updated ? `✔ Updated yt-dlp to ${updated}. Trying again...\n` : 'No newer yt-dlp is available. If this keeps happening, refresh your cookies file or check the PO-token server in Tools & Engines.\n' });
  return !!updated;
}

function isTwitchRestrictedText(text) {
  return /subscriber-only/i.test(text) || /only available to subscribers/i.test(text) || /'NoneType' object is not subscriptable/i.test(text);
}

async function runYtdlp(opts, broadcast) {
  opts.url = sanitizeStreamUrl(opts.url);
  let subOnlyMeta = opts._subOnlyMeta || opts._kickMeta || null;

  const isHlsClip = (opts.startTime || opts.endTime) &&
    (opts.url.includes('twitch.tv') || opts.url.includes('kick.com') || opts.url.includes('.m3u8'));

  if (isHlsClip && !opts._fallbackStandard) {
    const ok = await downloadHlsClip(opts, broadcast);
    if (ok) return;
    broadcast({ type: 'stdout', text: `[HLS-Native] Falling back to standard yt-dlp runner...\n` });
  }

  if (opts.url.includes('/community') || opts.url.includes('/posts')) {
    await ensureYpdl(opts.autoYpdl !== false && opts.autoYpdl !== 'false', (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
    const ypdl = getYpdlPath();
    const cleanUrl = opts.url.replace(/\/community\/?$/, '').replace(/\/posts\/?$/, '');
    const channelName = cleanUrl.split('/').pop();
    const outDir = path.join(opts.outputDir || process.cwd(), `${channelName}_community`);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const args = ['-f', outDir, cleanUrl];
    const child = spawnRunner(ypdl, args, { ...opts, suppressExit: true }, broadcast);
    child.on('close', async (code) => {
      if (code === 0 && !child._isKilledByUser) {
        const jsonPath = path.join(outDir, `${channelName}_posts.json`);
        await downloadCommunityImages(jsonPath, broadcast);
      }
      broadcast({ type: 'exit', code: child._isKilledByUser ? null : code });
    });
    return;
  }

  if (opts.getUrl) {
    const ytDlp = getYtdlpPath();
    const args = [opts.url, '-f', opts.format, '-g'];
    if (opts.cookiesPath && fs.existsSync(opts.cookiesPath)) args.push('--cookies', opts.cookiesPath);
    let getUrlSubOnlyErr = false;
    const child = spawnRunner(ytDlp, args, { ...opts, suppressExit: true }, broadcast);
    child.stderr.on('data', (d) => {
      const text = d.toString();
      if (isTwitchRestrictedText(text)) {
        getUrlSubOnlyErr = true;
      }
    });
    child.on('close', async (code) => {
      if (code !== 0 && getUrlSubOnlyErr && (opts.twitchSubOnly === true || opts.twitchSubOnly === 'true') && isTwitchVodUrl(opts.url)) {
        try {
          const subRes = await resolveTwitchSubOnlyVod(opts.url, opts);
          if (subRes && subRes.success) {
            broadcast({ type: 'stdout', text: `✔ [Twitch Sub-Only] Resolved sub-only stream: "${subRes.metadata.title}" (${subRes.bestQuality})\n` });
            broadcast({ type: 'stdout', text: `${subRes.bestUrl}\n` });
            broadcast({ type: 'exit', code: 0 });
            return;
          }
        } catch (e) { }
      }
      broadcast({ type: 'exit', code: child._isKilledByUser ? null : code });
    });
    return;
  }

  await prepareEnv(opts, broadcast);
  const ytDlp = getYtdlpPath();
  const ffmpegPath = getFfmpegPath();
  const args = [
    opts.url,
    '-f', opts.format,
    '--merge-output-format', opts.container || 'mp4',
    '--remote-components', 'ejs:github',
    '--no-part'
  ];
  if (ffmpegPath && ffmpegPath !== 'ffmpeg' && fs.existsSync(ffmpegPath)) {
    args.push('--ffmpeg-location', ffmpegPath);
  }

  if (opts.skipDownload) {
    args.push('--skip-download');
  } else {
    args.push('--embed-metadata');
  }

  let subLangs = [];
  if (opts.dlSubs) {
    args.push('--write-subs', '--write-auto-subs');
    subLangs.push('en');
    if (opts.embedSubs && !opts.skipDownload) {
      args.push('--embed-subs', '--convert-subs', 'srt');
    }
  } else {
    args.push('--no-write-subs');
  }

  if (opts.dlChat) {
    if (!opts.dlSubs) args.push('--write-subs');
    subLangs.push('live_chat');
  }
  if (subLangs.length > 0) {
    args.push('--sub-langs', subLangs.join(','));
  }

  if (opts.dlComments) {
    args.push('--write-comments', '--write-info-json');
  } else {
    args.push('--no-write-comments');
  }

  if (opts.dlDesc) {
    args.push('--write-description');
  } else {
    args.push('--no-write-description');
  }

  if (opts.dlTitle) {
    args.push('--print-to-file', '%(title)s', '%(title)s.title.txt');
  }

  const hasCookies = !!(opts.cookiesPath && fs.existsSync(opts.cookiesPath));
  if (hasCookies) args.push('--cookies', opts.cookiesPath);
  if (opts.concurrent && parseInt(opts.concurrent) > 1) {
    args.push('--concurrent-fragments', String(opts.concurrent));
  }
  if (opts.ignoreSsl === true || opts.ignoreSsl === 'true' || opts.ignoreSsl === 'y') {
    args.push('--no-check-certificate');
  }
  if (opts.proxy) {
    args.push('--proxy', opts.proxy);
  }
  if (opts.client && opts.client !== 'default') {
    args.push('--extractor-args', `youtube:player_client=${opts.client}`);
  }
  if (hasCookies && (opts.url.includes('youtube.com') || opts.url.includes('youtu.be'))) {
    // With cookies (a signed-in session), YouTube's high-res/DASH formats for several
    // player clients (e.g. web_creator) require a GVS PO Token, which yt-dlp can only get
    // from a real bgutil-ytdlp-pot-provider server (configured via the bgutil server URL
    // setting — see ensure-bgutil-plugin.js). Without one, yt-dlp hard-skips those formats
    // regardless of this flag and falls back to a legacy ~360p format; this flag is a
    // best-effort ask to keep formats that are merely missing a *player* PO token (a
    // softer, non-GVS requirement some clients/warnings use interchangeably).
    args.push('--extractor-args', 'youtube:formats=missing_pot');
  }
  let isClip = !!(opts.startTime || opts.endTime);
  if (isClip) {
    const startVal = opts.startTime ? opts.startTime.trim() : '0';
    const endVal = opts.endTime ? opts.endTime.trim() : 'inf';

    args.push('--download-sections', `*${startVal}-${endVal}`);

    // If m3u8 or livestream VOD, apply resilient reconnect args with fast HLS seeking
    if (opts.url.includes('.m3u8') || opts.url.includes('twitch.tv') || opts.url.includes('kick.com')) {
      const includeDiscardcorrupt = !!opts._discardcorruptRetry;
      const fetchFflags = includeDiscardcorrupt ? '+genpts+discardcorrupt+igndts' : '+genpts+igndts';
      args.push('--downloader-args', `ffmpeg_i:-reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 30 -reconnect_on_network_error 1 -reconnect_on_http_error 4xx,5xx -err_detect ignore_err -fflags ${fetchFflags}`);
    }

    // Add exact requested clip tag to filename
    const startTag = opts.startTime ? opts.startTime.replace(/:/g, '.') : '0';
    const endTag = opts.endTime ? opts.endTime.replace(/:/g, '.') : 'end';
    if (subOnlyMeta) {
      const cleanTitle = sanitizeFilename(subOnlyMeta.title || 'VOD');
      const tagId = subOnlyMeta.vodId || subOnlyMeta.channel || '';
      args.push('-o', `${cleanTitle}${tagId ? ` [${tagId}]` : ''} [${startTag}-${endTag}].%(ext)s`);
    } else {
      args.push('-o', `%(title)s [%(id)s] [${startTag}-${endTag}].%(ext)s`);
    }
  } else if (subOnlyMeta) {
    const cleanTitle = sanitizeFilename(subOnlyMeta.title || 'VOD');
    const tagId = subOnlyMeta.vodId || subOnlyMeta.channel || '';
    args.push('-o', `${cleanTitle}${tagId ? ` [${tagId}]` : ''}.%(ext)s`);
  }

  if (subOnlyMeta) {
    const vodUrl = subOnlyMeta.vodId
      ? (subOnlyMeta.source === 'kick' ? `https://kick.com/${subOnlyMeta.channel}/videos/${subOnlyMeta.vodId}` : `https://www.twitch.tv/videos/${subOnlyMeta.vodId}`)
      : (opts._originalTwitchUrl || opts._originalUrl || opts.url);
    const artist = subOnlyMeta.displayName || subOnlyMeta.channel;

    if (artist) {
      args.push('--parse-metadata', '%(title)s:%(artist)s');
      args.push('--replace-in-metadata', 'artist', '^.*$', artist);
      args.push('--parse-metadata', '%(title)s:%(uploader)s');
      args.push('--replace-in-metadata', 'uploader', '^.*$', artist);
      args.push('--parse-metadata', '%(title)s:%(creator)s');
      args.push('--replace-in-metadata', 'creator', '^.*$', artist);
      args.push('--parse-metadata', '%(title)s:%(channel)s');
      args.push('--replace-in-metadata', 'channel', '^.*$', artist);
      args.push('--parse-metadata', '%(title)s:%(uploader_id)s');
      args.push('--replace-in-metadata', 'uploader_id', '^.*$', artist);
    }
    if (vodUrl) {
      args.push('--parse-metadata', '%(title)s:%(webpage_url)s');
      args.push('--replace-in-metadata', 'webpage_url', '^.*$', vodUrl);
      args.push('--parse-metadata', '%(title)s:%(description)s');
      args.push('--replace-in-metadata', 'description', '^.*$', vodUrl);
      args.push('--parse-metadata', '%(title)s:%(comment)s');
      args.push('--replace-in-metadata', 'comment', '^.*$', vodUrl);
    }
    if (subOnlyMeta.title) {
      args.push('--replace-in-metadata', 'title', '^.*$', subOnlyMeta.title);
    }
  }

  // "youtube:po_token=pot:bgutil" (script mode, no server) used to be pushed here when
  // no URL was set, but it's not valid po_token syntax and yt-dlp just warns and ignores
  // it — a working PO Token needs an actual bgutil-http server (see ensure-bgutil-plugin.js).
  if (opts.bgutilUrl) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${opts.bgutilUrl}`);
  }

  if (opts.extraArgs) {
    let extra = [...opts.extraArgs];
    if (!opts.dlThumb) {
      extra = extra.filter(a => a !== '--write-thumbnail' && a !== '--write-all-thumbnails');
    }
    if (!opts.embedThumb) {
      extra = extra.filter(a => a !== '--embed-thumbnail');
    }
    args.push(...extra);
  }

  if (opts.dlThumb) {
    args.push('--write-thumbnail');
  } else {
    args.push('--no-write-thumbnail');
  }

  if (opts.embedThumb && !opts.skipDownload) {
    args.push('--embed-thumbnail');
  } else {
    args.push('--no-embed-thumbnail');
  }

  if (opts._subOnlyTempDir) {
    opts.tempDir = opts._subOnlyTempDir;
    opts.keepTemp = false;
  } else if (isChannelOrPlaylist(opts.url)) {
    opts.tempDir = path.join(opts.outputDir, getChannelFolderName(opts.url));
    opts.keepTemp = true;
  } else if (subOnlyMeta && subOnlyMeta.vodId) {
    opts.tempDir = path.join(opts.outputDir, getFolderName(`https://www.twitch.tv/videos/${subOnlyMeta.vodId}`));
    opts.keepTemp = false;
  } else {
    opts.tempDir = path.join(opts.outputDir, getFolderName(opts.url));
    opts.keepTemp = false;
  }
  // the exit is announced once, below, after the files are in their final place
  const childOpts = { ...opts, suppressExit: true };

  let downloadedFilePath = null;
  let downloadedMediaDuration = 0;
  let needsRepair = false;
  let isSubOnlyError = false;
  let ytBlocked = false;

  const child = spawnRunner(ytDlp, args, childOpts, broadcast);

  const captureOutput = (d) => {
    const text = d.toString();
    if (YT_BLOCKED_RE.test(text)) ytBlocked = true;
    if (text.includes('Initialization fragment found after media fragments')) {
      needsRepair = true;
    }
    if (isTwitchRestrictedText(text)) {
      if (!isSubOnlyError && /'NoneType' object is not subscriptable/i.test(text) && isTwitchVodUrl(opts.url)) broadcast({ type: 'stdout', text: TWITCH_NO_TOKEN_HINT });
      isSubOnlyError = true;
    }
    const timeMatches = text.matchAll(/time=(\d+:\d+:\d+(?:\.\d+)?)/g);
    for (const m of timeMatches) {
      const t = hmsToSecs(m[1]);
      if (t > downloadedMediaDuration) downloadedMediaDuration = t;
    }
    const dest = text.match(/\[download\]\s+Destination:\s+(.+)/i) ||
      text.match(/\[Merger\]\s+Merging formats into "(.+?)"/i) ||
      text.match(/\[download\]\s+(.+?)\s+has already been downloaded/i);
    if (dest && dest[1]) {
      const p = dest[1].trim();
      downloadedFilePath = path.isAbsolute(p) ? p : path.join(opts.tempDir || opts.outputDir, p);
    }
  };

  child.stdout.on('data', captureOutput);
  child.stderr.on('data', captureOutput);

  const finish = async (code) => {
    if (child._isKilledByUser) return; // spawnRunner already announced the stop

    if (code !== 0 && ytBlocked && !opts._ytUpdateRetry && isYoutubeUrl(opts.url)) {
      const updated = await updateYtdlpAfterBlock(broadcast);
      // A non-default player client (e.g. Web Creator) can get 403 on the actual media with cookies; the default client works.
      const noClient = withoutPlayerClient(opts.extraArgs);
      if (updated || noClient) {
        if (noClient) broadcast({ type: 'stdout', text: '▶ The selected YouTube player client was refused. Retrying with the default client...\n' });
        await runYtdlp({ ...opts, extraArgs: noClient || opts.extraArgs, _ytUpdateRetry: true, suppressExit: false }, broadcast);
        return;
      }
    }

    if (code !== 0 && isSubOnlyError && (opts.twitchSubOnly === true || opts.twitchSubOnly === 'true') && !opts._subOnlyRetry && isTwitchVodUrl(opts.url)) {
      broadcast({ type: 'stdout', text: `\n▶ [Twitch Sub-Only] Subscriber-only VOD detected. Resolving stream...\n` });
      try {
        const subRes = await resolveTwitchSubOnlyVod(opts.url, opts);
        if (subRes && subRes.success) {
          broadcast({ type: 'stdout', text: `✔ [Twitch Sub-Only] Resolved sub-only stream: "${subRes.metadata.title}" (${subRes.bestQuality})\n` });
          await runYtdlp({
            ...opts,
            url: subRes.bestUrl,
            _subOnlyRetry: true,
            _subOnlyMeta: subRes.metadata,
            _subOnlyTempDir: opts.tempDir,
            suppressExit: false
          }, broadcast);
          return;
        } else {
          broadcast({ type: 'stdout', text: `⚠ [Twitch Sub-Only] Notice: ${subRes?.error || 'Could not resolve stream'}.\n` });
        }
      } catch (e) {
        broadcast({ type: 'stdout', text: `⚠ [Twitch Sub-Only] Error: ${e.message}.\n` });
      }
    }

    if (code !== 0 && (opts.twitchSubOnly === true || opts.twitchSubOnly === 'true') && isKickVodUrl(opts.url) && !opts._kickRetry) {
      broadcast({ type: 'stdout', text: `\n▶ [Kick VOD] Resolving Kick stream & master playlist...\n` });
      try {
        const kickRes = await resolveKickVod(opts.url, opts);
        if (kickRes && kickRes.success) {
          broadcast({ type: 'stdout', text: `✔ [Kick VOD] Resolved: "${kickRes.title}"\n` });
          await runYtdlp({
            ...opts,
            url: kickRes.m3u8Url,
            _kickRetry: true,
            _kickMeta: kickRes,
            _subOnlyTempDir: opts.tempDir,
            suppressExit: false
          }, broadcast);
          return;
        } else {
          broadcast({ type: 'stdout', text: `⚠ [Kick VOD] Notice: ${kickRes?.error || 'Could not resolve stream'}.\n` });
        }
      } catch (e) {
        broadcast({ type: 'stdout', text: `⚠ [Kick VOD] Error: ${e.message}.\n` });
      }
    }

    if (code !== 0 && opts.autoRepair && needsRepair) {
      broadcast({ type: 'stdout', text: `\n▶ [Auto-Repair] Initialization fragment error detected. Triggering repair sequence...\n` });
      await interceptYtdlpAutoRepair(opts, broadcast);
      return;
    }

    if (code !== 0 && (opts.startTime || opts.endTime) && !opts._discardcorruptRetry) {
      await runYtdlp({ ...opts, _discardcorruptRetry: true }, broadcast);
      return;
    }

    const searchDir = opts.tempDir || opts.outputDir;
    let recoveredFile = await resolveTempFiles(searchDir);
    if (recoveredFile) {
      broadcast({ type: 'stdout', text: `\n✔ [Windows File Lock Recovery] Successfully finalized ${path.basename(recoveredFile)}\n` });
      code = 0;
    }

    if (code === 0 && (opts.startTime || opts.endTime)) {
      let targetFile = recoveredFile || downloadedFilePath;
      if (!targetFile || !fs.existsSync(targetFile)) {
        if (fs.existsSync(searchDir)) {
          const files = fs.readdirSync(searchDir);
          const vFile = files.find(f => (f.endsWith('.mp4') || f.endsWith('.mkv') || f.endsWith('.webm') || f.endsWith('.ts')) && !f.includes('.temp') && !f.includes('smartcut_'));
          if (vFile) targetFile = path.join(searchDir, vFile);
        }
      }
      if (targetFile && fs.existsSync(targetFile)) {
        const finalDest = path.join(opts.outputDir, path.basename(targetFile));

        const startSec = opts.startTime ? hmsToSecs(opts.startTime) : 0;
        const endSec = opts.endTime ? hmsToSecs(opts.endTime, true) : 0;
        const clipDuration = (endSec > startSec) ? (endSec - startSec) : 0;

        const isInsideTemp = opts.tempDir && path.resolve(targetFile).startsWith(path.resolve(opts.tempDir));

        if (isInsideTemp) {
          const cutCode = await smartCutClip(targetFile, finalDest, clipDuration, broadcast);
          if (cutCode === 0 && fs.existsSync(finalDest) && fs.statSync(finalDest).size > 1000) {
            broadcast({ type: 'stdout', text: `\n✔ [Smart-Cut] Video successfully processed and saved to ${finalDest}\n` });
            try { fs.rmSync(opts.tempDir, { recursive: true, force: true }); } catch (e) { }
          } else {
            broadcast({ type: 'stderr', text: `\n⚠ [Smart-Cut] Smart-Cut returned code ${cutCode}, moving original file.\n` });
            await moveFilesUp(opts.tempDir, opts.outputDir);
          }
        } else {
          // If already in outputDir, run smartCutClip to a temp file then safe-replace
          const tempDest = path.join(opts.outputDir, `smartcut_final_${Date.now()}_${path.basename(targetFile)}`);
          const cutCode = await smartCutClip(targetFile, tempDest, clipDuration, broadcast);
          if (cutCode === 0 && fs.existsSync(tempDest) && fs.statSync(tempDest).size > 1000) {
            await safeReplaceFile(tempDest, finalDest);
            broadcast({ type: 'stdout', text: `\n✔ [Smart-Cut] Video successfully processed and saved to ${finalDest}\n` });
          } else {
            await fixTimestamps(targetFile, broadcast);
          }
        }
      }
    }

    if (code === 0 && opts.tempDir && !opts.keepTemp && fs.existsSync(opts.tempDir)) {
      await moveFilesUp(opts.tempDir, opts.outputDir);
    }

    if (!opts.suppressExit) {
      broadcast({ type: 'exit', code });
    }
  };
  child.on('close', (code) => finish(code).catch((err) => {
    broadcast({ type: 'stderr', text: `Could not finish the download: ${err.message}\n` });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: 1 });
  }));
}

// 3. Batch Downloader
async function runBatch(opts, broadcast) {
  opts._isPaused = false;
  opts._isAborted = false;

  let isBatchExited = false;
  const batchRunnerId = `batch_${Date.now()}`;
  const safeBroadcastExit = (code = null) => {
    if (isBatchExited) return;
    isBatchExited = true;
    activeProcs.delete(batchRunnerId);
    broadcast({ type: 'exit', code });
  };

  activeProcs.set(batchRunnerId, {
    opts,
    kill: () => {
      opts._isAborted = true;
      opts._isPaused = false;
      safeBroadcastExit(null);
    }
  });

  await prepareEnv(opts, broadcast);
  if (opts._isAborted) {
    safeBroadcastExit(null);
    return;
  }
  const ytDlp = getYtdlpPath();

  // We handle batch downloading recursively in JS to allow for the rest intervals
  let urls = (opts.urls || []).map(u => ({ url: u, isRetry: false }));
  let restTime = parseInt(opts.rest) || 0;
  let batchTotal = urls.length;
  let completedCount = 0;

  // Create a recursive function to process the queue
  async function processQueue() {
    if (opts._isAborted) {
      safeBroadcastExit(null);
      return;
    }
    if (opts._isPaused) {
      await new Promise(resolve => {
        const check = setInterval(() => {
          if (!opts._isPaused || opts._isAborted) {
            clearInterval(check);
            resolve();
          }
        }, 200);
      });
      if (opts._isAborted) {
        safeBroadcastExit(null);
        return;
      }
    }

    // Read any queue updates (added, removed, or reordered items)
    try {
      const uFile = path.join(opts.outputDir, 'queue_update.json');
      if (fs.existsSync(uFile)) {
        const updateData = JSON.parse(fs.readFileSync(uFile, 'utf-8'));
        if (Array.isArray(updateData.remainingUrls)) {
          urls = updateData.remainingUrls.map(u => ({ url: u, isRetry: false }));
          batchTotal = completedCount + urls.length;
        }
        try { fs.unlinkSync(uFile); } catch (_) {}
        broadcast({ type: 'stdout', text: `\n[Batch] Queue updated. ${urls.length} remaining item(s).\n` });
      }
    } catch (e) { }

    // Read any new urls added to queue_additions.txt (legacy / simple append)
    try {
      const qFile = path.join(opts.outputDir, 'queue_additions.txt');
      if (fs.existsSync(qFile)) {
        const added = fs.readFileSync(qFile, 'utf-8').split('\n').filter(u => u.trim());
        urls.push(...added.map(u => ({ url: u, isRetry: false })));
        batchTotal += added.length;
        try { fs.unlinkSync(qFile); } catch (_) {}
        broadcast({ type: 'stdout', text: `\n[Batch] Added ${added.length} new URLs from queue.\n` });
      }
    } catch (e) { }

    // Check for updated rest state
    try {
      const rFile = path.join(opts.outputDir, 'rest_state.txt');
      if (fs.existsSync(rFile)) {
        const newRest = parseInt(fs.readFileSync(rFile, 'utf-8'));
        if (!isNaN(newRest)) restTime = newRest;
        fs.unlinkSync(rFile);
      }
    } catch (e) { }

    // links added while the batch runs skip the check at the start
    while (urls.length && isOptionLike(urls[0].url)) {
      broadcast({ type: 'stderr', text: `[Batch] Skipped "${urls.shift().url}": a link cannot start with "-".\n` });
    }

    if (urls.length === 0) {
      broadcast({ type: 'stdout', text: `\n[Batch] Queue empty. Done.\n` });
      safeBroadcastExit(0);
      return;
    }

    const currentJob = urls.shift();
    const currentUrl = sanitizeStreamUrl(currentJob.url);
    completedCount++;
    broadcast({ type: 'stdout', text: `\n[${completedCount}/${batchTotal}] Processing: ${currentUrl}\n` });

    if (currentUrl.includes('/community') || currentUrl.includes('/posts')) {
      await ensureYpdl(opts.autoYpdl !== false && opts.autoYpdl !== 'false', (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
      const ypdl = getYpdlPath();
      const cleanUrl = currentUrl.replace(/\/community\/?$/, '').replace(/\/posts\/?$/, '');
      const channelName = cleanUrl.split('/').pop();
      const outDir = path.join(opts.outputDir || process.cwd(), `${channelName}_community`);
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

      const args = ['-f', outDir, cleanUrl];
      const child = spawnRunner(ypdl, args, { ...opts, suppressExit: true }, broadcast);

      child.on('close', async (code) => {
        if (child._isKilledByUser || opts._isAborted) {
          broadcast({ type: 'stdout', text: '\n[Batch] Stopped by user.\n' });
          safeBroadcastExit(null);
        } else {
          if (code === 0) {
            const jsonPath = path.join(outDir, `${channelName}_posts.json`);
            await downloadCommunityImages(jsonPath, broadcast);
            broadcast({ type: 'stdout', text: `\n[Batch] Finished processing: ${currentUrl}\n` });
          } else {
            try {
              fs.appendFileSync(path.join(opts.outputDir, 'failed.txt'), currentUrl + '\n');
            } catch (e) { }
            broadcast({ type: 'stdout', text: `\n[Batch] Download failed: ${currentUrl}\n` });
          }
          if (restTime > 0 && urls.length > 0) {
            broadcast({ type: 'stdout', text: `\n[Batch] Resting for ${restTime} seconds...\n` });
            let ypdlTimer = null;
            let ypdlRemaining = restTime * 1000;
            let ypdlStarted = Date.now();
            const restPid = -Date.now();
            const startYpdlTimer = () => {
              ypdlStarted = Date.now();
              ypdlTimer = setTimeout(() => {
                activeProcs.delete(restPid);
                processQueue();
              }, ypdlRemaining);
            };
            activeProcs.set(restPid, {
              opts,
              pause: () => {
                clearTimeout(ypdlTimer);
                ypdlRemaining = Math.max(0, ypdlRemaining - (Date.now() - ypdlStarted));
              },
              resume: () => {
                if (ypdlRemaining > 0) startYpdlTimer();
                else {
                  activeProcs.delete(restPid);
                  processQueue();
                }
              },
              kill: () => {
                clearTimeout(ypdlTimer);
                activeProcs.delete(restPid);
                safeBroadcastExit(null);
              }
            });
            broadcast({ type: 'pid', pid: restPid });
            if (!opts._isPaused) startYpdlTimer();
          } else {
            processQueue();
          }
        }
      });
      return;
    }

    const handleNextBatchItem = (wasSkippedLive, currentJob, currentUrl) => {
      if (opts._isAborted) {
        safeBroadcastExit(null);
        return;
      }
      if (urls.length > 0) {
        if (wasSkippedLive && !currentJob.isRetry) {
          processQueue();
        } else if (restTime > 0) {
          broadcast({ type: 'stdout', text: `\n[Batch] Waiting ${restTime} minutes before next download...\n` });
          broadcast({ type: 'rest-start', minutes: restTime });
          let elapsed = 0;
          let totalMs = restTime * 60 * 1000;
          let isRestPaused = !!opts._isPaused;
          let lastTick = Date.now();

          const intervalId = setInterval(() => {
            if (opts._isAborted) {
              clearInterval(intervalId);
              activeProcs.delete(restPid);
              safeBroadcastExit(null);
              return;
            }
            if (opts._isPaused || isRestPaused) {
              lastTick = Date.now();
              return;
            }
            try {
              const sFile = path.join(opts.outputDir, 'skip_rest.txt');
              if (fs.existsSync(sFile)) {
                fs.unlinkSync(sFile);
                clearInterval(intervalId);
                activeProcs.delete(restPid);
                broadcast({ type: 'stdout', text: `\n[Batch] Rest skipped.\n` });
                broadcast({ type: 'rest-end' });
                processQueue();
                return;
              }
            } catch (e) { }
            try {
              const rFile = path.join(opts.outputDir, 'rest_state.txt');
              if (fs.existsSync(rFile)) {
                const newRest = parseInt(fs.readFileSync(rFile, 'utf-8'));
                fs.unlinkSync(rFile);
                if (!isNaN(newRest)) {
                  restTime = newRest;
                  if (newRest === 0) {
                    clearInterval(intervalId);
                    activeProcs.delete(restPid);
                    broadcast({ type: 'stdout', text: `\n[Batch] Rest disabled. Continuing...\n` });
                    broadcast({ type: 'rest-end' });
                    processQueue();
                    return;
                  }
                  totalMs = newRest * 60 * 1000;
                }
              }
            } catch (e) { }
            const now = Date.now();
            elapsed += (now - lastTick);
            lastTick = now;
            if (elapsed >= totalMs) {
              clearInterval(intervalId);
              activeProcs.delete(restPid);
              broadcast({ type: 'rest-end' });
              processQueue();
            }
          }, 500);

          const restPid = -Date.now();
          activeProcs.set(restPid, {
            opts,
            pause: () => {
              isRestPaused = true;
              broadcast({ type: 'rest-paused', remainingMs: Math.max(0, totalMs - elapsed) });
            },
            resume: () => {
              isRestPaused = false;
              lastTick = Date.now();
              broadcast({ type: 'rest-resumed', remainingMs: Math.max(0, totalMs - elapsed) });
            },
            kill: () => {
              clearInterval(intervalId);
              activeProcs.delete(restPid);
              broadcast({ type: 'rest-end' });
              safeBroadcastExit(null);
            }
          });
          broadcast({ type: 'pid', pid: restPid });
        } else {
          const isYt = (u) => u.includes('youtube.com') || u.includes('youtu.be');
          if (isYt(currentUrl) && isYt(urls[0].url)) {
            broadcast({ type: 'stdout', text: `\n[Batch] Auto-resting 5 seconds between YouTube downloads...\n` });
            let ytTimer = null;
            let ytRemaining = 5000;
            let ytStarted = Date.now();
            const restPid = -Date.now();
            const startYtTimer = () => {
              ytStarted = Date.now();
              ytTimer = setTimeout(() => {
                activeProcs.delete(restPid);
                processQueue();
              }, ytRemaining);
            };
            activeProcs.set(restPid, {
              opts,
              pause: () => {
                clearTimeout(ytTimer);
                ytRemaining = Math.max(0, ytRemaining - (Date.now() - ytStarted));
              },
              resume: () => {
                if (ytRemaining > 0) startYtTimer();
                else {
                  activeProcs.delete(restPid);
                  processQueue();
                }
              },
              kill: () => {
                clearTimeout(ytTimer);
                activeProcs.delete(restPid);
                safeBroadcastExit(null);
              }
            });
            broadcast({ type: 'pid', pid: restPid });
            if (!opts._isPaused) {
              startYtTimer();
            }
          } else {
            processQueue();
          }
        }
      } else {
        try {
          const uFile = path.join(opts.outputDir, 'queue_update.json');
          if (fs.existsSync(uFile)) {
            const updateData = JSON.parse(fs.readFileSync(uFile, 'utf-8'));
            if (Array.isArray(updateData.remainingUrls) && updateData.remainingUrls.length > 0) {
              urls = updateData.remainingUrls.map(u => ({ url: u, isRetry: false }));
              batchTotal = completedCount + urls.length;
              try { fs.unlinkSync(uFile); } catch (_) {}
              broadcast({ type: 'stdout', text: `\n[Batch] Queue updated. ${urls.length} remaining item(s).\n` });
              processQueue();
              return;
            }
          }
          const qFile = path.join(opts.outputDir, 'queue_additions.txt');
          if (fs.existsSync(qFile)) {
            const added = fs.readFileSync(qFile, 'utf-8').split('\n').filter(u => u.trim());
            if (added.length > 0) {
              urls.push(...added.map(u => ({ url: u, isRetry: false })));
              batchTotal += added.length;
              try { fs.unlinkSync(qFile); } catch (_) {}
              broadcast({ type: 'stdout', text: `\n[Batch] Added ${added.length} new URLs from queue.\n` });
              processQueue();
              return;
            }
          }
        } catch (e) { }
        safeBroadcastExit(0);
      }
    };

    if (await interceptYtdlpAutoRepair({ ...opts, url: currentUrl, suppressExit: true }, broadcast)) {
      broadcast({ type: 'stdout', text: `\n[Batch] Finished processing: ${currentUrl}\n` });
      handleNextBatchItem(false, currentJob, currentUrl);
      return;
    }

    const ytDlp = getYtdlpPath();
    const ffmpegPath = getFfmpegPath();
    const args = [
      currentUrl,
      '-f', opts.format,
      '--merge-output-format', opts.container || 'mp4',
      '--ffmpeg-location', ffmpegPath,
      '--remote-components', 'ejs:github',
      '--no-part',
      '--downloader-args', 'ffmpeg_i:-hwaccel auto',
      '--postprocessor-args', 'ffmpeg_i:-hwaccel auto'
    ];
    if (currentJob.isSubOnlyRetry && currentJob.subOnlyMeta) {
      args.push('-o', `${currentJob.subOnlyMeta.title} [${currentJob.subOnlyMeta.vodId}].%(ext)s`);
      if (currentJob.subOnlyMeta.title) {
        args.push('--parse-metadata', `${currentJob.subOnlyMeta.title.replace(/:/g, '\\:')}:%(title)s`);
      }
      const vodUrl = currentJob.subOnlyMeta.vodId ? `https://www.twitch.tv/videos/${currentJob.subOnlyMeta.vodId}` : (currentJob.originalUrl || currentUrl);
      if (vodUrl) {
        const escapedVodUrl = vodUrl.replace(/:/g, '\\:');
        args.push('--parse-metadata', `${escapedVodUrl}:%(webpage_url)s`);
        args.push('--parse-metadata', `${escapedVodUrl}:%(description)s`);
        args.push('--parse-metadata', `${escapedVodUrl}:%(comment)s`);
      }
      const artist = currentJob.subOnlyMeta.displayName || currentJob.subOnlyMeta.channel;
      if (artist) {
        args.push('--parse-metadata', `${artist.replace(/:/g, '\\:')}:%(creator)s`);
      }
    }

    if (opts.skipDownload) {
      args.push('--skip-download');
    } else {
      args.push('--embed-metadata');
    }

    let subLangs = [];
    if (opts.dlSubs) {
      args.push('--write-subs', '--write-auto-subs');
      subLangs.push('en');
      if (opts.embedSubs && !opts.skipDownload) {
        args.push('--embed-subs', '--convert-subs', 'srt');
      }
    } else {
      args.push('--no-write-subs');
    }

    if (opts.dlChat) {
      if (!opts.dlSubs) args.push('--write-subs');
      subLangs.push('live_chat');
    }
    if (subLangs.length > 0) {
      args.push('--sub-langs', subLangs.join(','));
    }

    if (opts.dlComments) {
      args.push('--write-comments', '--write-info-json');
    } else {
      args.push('--no-write-comments');
    }

    if (opts.dlDesc) {
      args.push('--write-description');
    } else {
      args.push('--no-write-description');
    }

    if (opts.dlTitle) {
      args.push('--print-to-file', '%(title)s', '%(title)s.title.txt');
    }

    if (opts.skipLive) args.push('--match-filter', '!is_live');
    const hasCookies = !!(opts.cookiesPath && fs.existsSync(opts.cookiesPath));
    if (hasCookies) args.push('--cookies', opts.cookiesPath);
    if (hasCookies && (currentUrl.includes('youtube.com') || currentUrl.includes('youtu.be'))) {
      // See the matching comment in runYtdlp: with cookies, several YouTube player
      // clients require a GVS PO Token our bgutil provider doesn't supply, so yt-dlp
      // drops the high-res formats instead of just trying them.
      args.push('--extractor-args', 'youtube:formats=missing_pot');
    }

    // "youtube:po_token=pot:bgutil" (script mode, no server) used to be pushed here when
    // no URL was set, but it's not valid po_token syntax and yt-dlp just warns and ignores
    // it — a working PO Token needs an actual bgutil-http server (see ensure-bgutil-plugin.js).
    if (opts.bgutilUrl) {
      args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${opts.bgutilUrl}`);
    }

    if (opts.concurrent && parseInt(opts.concurrent) > 1) {
      args.push('--concurrent-fragments', String(opts.concurrent));
    }

    if (opts.extraArgs) {
      let extra = [...opts.extraArgs];
      if (!opts.dlThumb) {
        extra = extra.filter(a => a !== '--write-thumbnail' && a !== '--write-all-thumbnails');
      }
      if (!opts.embedThumb) {
        extra = extra.filter(a => a !== '--embed-thumbnail');
      }
      args.push(...extra);
    }

    if (opts.dlThumb) {
      args.push('--write-thumbnail');
    } else {
      args.push('--no-write-thumbnail');
    }

    if (opts.embedThumb && !opts.skipDownload) {
      args.push('--embed-thumbnail');
    } else {
      args.push('--no-embed-thumbnail');
    }

    let tempDir;
    if (currentJob.subOnlyTempDir) {
      tempDir = currentJob.subOnlyTempDir;
      opts.keepTemp = false;
    } else if (isChannelOrPlaylist(currentUrl)) {
      tempDir = path.join(opts.outputDir, getChannelFolderName(currentUrl));
      opts.keepTemp = true;
    } else if (currentJob.isSubOnlyRetry && currentJob.subOnlyMeta?.vodId) {
      tempDir = path.join(opts.outputDir, getFolderName(`https://www.twitch.tv/videos/${currentJob.subOnlyMeta.vodId}`));
      opts.keepTemp = false;
    } else {
      tempDir = path.join(opts.outputDir, getFolderName(currentUrl));
      opts.keepTemp = false;
    }
    opts.tempDir = tempDir;

    if (tempDir && !opts.keepTemp && !opts.resumeSaved && fs.existsSync(tempDir)) { // resumeSaved: keep partial files
      try {
        const staleFiles = fs.readdirSync(tempDir);
        for (const sf of staleFiles) {
          try { fs.rmSync(path.join(tempDir, sf), { recursive: true, force: true }); } catch (e) {}
        }
      } catch (e) {}
    }

    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

    const child = spawn(ytDlp, args, { cwd: tempDir, stdio: ['pipe', 'pipe', 'pipe'], env: baseEnv });
    child.opts = opts;
    activeProcs.set(child.pid, child);
    broadcast({ type: 'pid', pid: child.pid });
    if (opts._isPaused) {
      pauseProcess(child.pid);
    }

    let wasSkippedLive = false;
    let needsRepair = false;
    let isSubOnlyError = false;
    let ytBlocked = false;
    child.stdout.on('data', (d) => {
      const text = d.toString();
      if (YT_BLOCKED_RE.test(text)) ytBlocked = true;
      if (text.includes('does not pass filter !is_live')) wasSkippedLive = true;
      broadcast({ type: 'stdout', text });
    });
    child.stderr.on('data', (d) => {
      const text = d.toString();
      if (YT_BLOCKED_RE.test(text)) ytBlocked = true;
      if (text.includes('Initialization fragment found after media fragments')) needsRepair = true;
      if (isTwitchRestrictedText(text)) {
        if (!isSubOnlyError && /'NoneType' object is not subscriptable/i.test(text) && isTwitchVodUrl(currentUrl)) broadcast({ type: 'stdout', text: TWITCH_NO_TOKEN_HINT });
        isSubOnlyError = true;
      }
      broadcast({ type: 'stderr', text });
    });

    child.on('close', async (code) => {
      activeProcs.delete(child.pid);
      if (child._isKilledByUser || opts._isAborted) {
        safeBroadcastExit(null);
        return;
      }

      if (opts._isPaused) {
        broadcast({ type: 'stdout', text: `\n[Batch] Paused. Waiting to resume before processing next item...\n` });
        await new Promise(resolve => {
          const check = setInterval(() => {
            if (!opts._isPaused || child._isKilledByUser || opts._isAborted) {
              clearInterval(check);
              resolve();
            }
          }, 250);
        });
        if (child._isKilledByUser || opts._isAborted) {
          safeBroadcastExit(null);
          return;
        }
      }

      if (code !== 0 && ytBlocked && !currentJob.ytUpdateRetry && !opts._ytChecked && isYoutubeUrl(currentUrl)) {
        opts._ytChecked = true;   // one update check per batch run, not one per failing item
        const updated = await updateYtdlpAfterBlock(broadcast);
        const noClient = withoutPlayerClient(opts.extraArgs);
        if (noClient) {
          broadcast({ type: 'stdout', text: '▶ The selected YouTube player client was refused. Retrying with the default client...\n' });
          opts.extraArgs = noClient;
        }
        if (updated || noClient) {
          if (child._isKilledByUser || opts._isAborted) { safeBroadcastExit(null); return; }
          urls.unshift({ url: currentUrl, isRetry: false, ytUpdateRetry: true, originalUrl: currentUrl });
          completedCount--;
          processQueue();
          return;
        }
      }

      if (code !== 0 && isSubOnlyError && (opts.twitchSubOnly === true || opts.twitchSubOnly === 'true') && !currentJob.isSubOnlyRetry && isTwitchVodUrl(currentUrl)) {
        broadcast({ type: 'stdout', text: `\n▶ [Twitch Sub-Only] Subscriber-only VOD detected. Resolving stream...\n` });
        try {
          const subRes = await resolveTwitchSubOnlyVod(currentUrl, opts);
          if (child._isKilledByUser || opts._isAborted) {
            safeBroadcastExit(null);
            return;
          }
          if (subRes && subRes.success) {
            broadcast({ type: 'stdout', text: `✔ [Twitch Sub-Only] Resolved sub-only stream: "${subRes.metadata.title}" (${subRes.bestQuality})\n` });
            urls.unshift({
              url: subRes.bestUrl,
              isRetry: false,
              isSubOnlyRetry: true,
              subOnlyMeta: subRes.metadata,
              subOnlyTempDir: tempDir,
              originalUrl: currentUrl
            });
            completedCount--;
            processQueue();
            return;
          }
        } catch (e) { }
      }

      if (code !== 0 && (opts.twitchSubOnly === true || opts.twitchSubOnly === 'true') && isKickVodUrl(currentUrl) && !currentJob.isKickRetry) {
        broadcast({ type: 'stdout', text: `\n▶ [Kick VOD] Resolving Kick stream: ${currentUrl}\n` });
        try {
          const kickRes = await resolveKickVod(currentUrl, opts);
          if (child._isKilledByUser || opts._isAborted) {
            safeBroadcastExit(null);
            return;
          }
          if (kickRes && kickRes.success) {
            broadcast({ type: 'stdout', text: `✔ [Kick VOD] Resolved: "${kickRes.title}"\n` });
            urls.unshift({
              url: kickRes.m3u8Url,
              isRetry: false,
              isSubOnlyRetry: true,
              isKickRetry: true,
              subOnlyMeta: {
                title: kickRes.title,
                vodId: kickRes.channel,
                displayName: kickRes.displayName || kickRes.channel
              },
              subOnlyTempDir: tempDir,
              originalUrl: currentUrl
            });
            completedCount--;
            processQueue();
            return;
          }
        } catch (e) { }
      }

      let isRepaired = false;
      if (code !== 0 && needsRepair && opts.autoRepair) {
        broadcast({ type: 'stdout', text: `\n▶ [Auto-Repair] Initialization fragment error detected in Batch. Triggering repair sequence...\n` });
        isRepaired = await interceptYtdlpAutoRepair({ ...opts, url: currentUrl, suppressExit: true }, broadcast);
        if (child._isKilledByUser || opts._isAborted) {
          safeBroadcastExit(null);
          return;
        }
      }

      if (!wasSkippedLive && (code === 0 || isRepaired)) {
        await moveFilesUp(tempDir, opts.outputDir);
        broadcast({ type: 'stdout', text: `\n[Batch] Finished processing: ${currentUrl}\n` });
      } else if (!wasSkippedLive && code !== 0 && !isRepaired) {
        try {
          fs.appendFileSync(path.join(opts.outputDir, 'failed.txt'), currentUrl + '\n');
        } catch (e) { }
        broadcast({ type: 'stdout', text: `\n[Batch] Download failed: ${currentUrl}\n` });
      }

      if (wasSkippedLive) {
        if (!currentJob.isRetry) {
          urls.push({ url: currentUrl, isRetry: true });
          completedCount--; // Revert completion tick
          broadcast({ type: 'stdout', text: `\n[Batch] Stream is live. Pushed to the end of the queue.\n` });
        } else {
          try {
            fs.appendFileSync(path.join(opts.outputDir, 'failed.txt'), currentUrl + '\n');
          } catch (e) { }
          broadcast({ type: 'stdout', text: `\n[Batch] Stream is STILL live. Skipped and logged to failed.txt.\n` });
        }
      }

      handleNextBatchItem(wasSkippedLive, currentJob, currentUrl);
    });

    child.on('error', (err) => {
      broadcast({ type: 'error', text: err.message });
      safeBroadcastExit(1);
    });
  }

  processQueue();
}

function getFfmpegEncodeArgs(opts) {
  let args = [];
  const encode = opts.encode;

  if (encode) {
    let codec = opts.codec || 'auto';
    if (codec === 'auto') {
      codec = getBestVideoEncoder(getFfmpegPath());
    }
    const quality = opts.quality || 'medium';
    const isNvenc = codec.includes('nvenc');
    const isAmf = codec.includes('amf');
    const isQsv = codec.includes('qsv');
    const isHevc = codec.includes('265') || codec.includes('hevc');

    args.push('-c:v', codec);

    let cq = '24', crf = isHevc ? '26' : '23';
    if (quality === 'lossless') { cq = '0'; crf = '0'; }
    else if (quality === 'near-lossless') { cq = '10'; crf = isHevc ? '14' : '12'; }
    else if (quality === 'high') { cq = '18'; crf = isHevc ? '20' : '18'; }
    else if (quality === 'medium') { cq = '24'; crf = isHevc ? '26' : '23'; }
    else if (quality === 'low') { cq = '30'; crf = isHevc ? '32' : '28'; }

    if (quality === 'lossless') {
      if (isNvenc) args.push('-rc', 'lossless');
      else if (isAmf) args.push('-rc', 'cqp', '-qp_i', '0', '-qp_p', '0', '-qp_b', '0');
      else if (isQsv) args.push('-global_quality', '1');
      else args.push('-crf', '0', '-preset', 'veryslow');
    } else if (quality === 'custom') {
      if (opts.bitrate && opts.bitrate !== 'source') args.push('-b:v', opts.bitrate);
    } else {
      if (isNvenc) args.push('-rc', 'vbr', '-cq', cq, '-preset', 'p4');
      else if (isAmf) args.push('-rc', 'cqp', '-qp_i', cq, '-qp_p', cq, '-qp_b', cq);
      else if (isQsv) args.push('-global_quality', cq);
      else args.push('-crf', crf, '-preset', 'medium');
    }

    if (opts.resolution && opts.resolution !== 'source') args.push('-s', opts.resolution);
    if (opts.fps && opts.fps !== 'source') args.push('-r', opts.fps);
    args.push('-c:a', 'aac');
    if (opts.audioBitrate && opts.audioBitrate !== 'source') args.push('-b:a', opts.audioBitrate);
  } else {
    args.push('-c', 'copy');
  }
  return args;
}

async function downloadDirectM3u8Native(url, opts, ffmpeg, metadataArgs, output, broadcast) {
  broadcast({ type: 'stdout', text: `\n▶ [Native HLS] Resolving HLS manifest in memory...\n` });

  let m3u8Text = '';
  try {
    m3u8Text = await fetchHttpText(url);
  } catch (e) {
    broadcast({ type: 'stderr', text: `⚠ [Native HLS] Failed to fetch playlist: ${e.message}. Falling back.\n` });
    return false;
  }

  let m3u8Url = url;

  // If master playlist with variants, select highest bandwidth variant
  if (m3u8Text.includes('#EXT-X-STREAM-INF')) {
    const lines = m3u8Text.split(/\r?\n/);
    let variantUrl = null;
    let maxBw = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF') && i + 1 < lines.length) {
        const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/i);
        const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
        const nextLine = lines[i + 1].trim();
        if (nextLine && !nextLine.startsWith('#')) {
          if (bw >= maxBw) {
            maxBw = bw;
            const base = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
            variantUrl = nextLine.startsWith('http') ? nextLine : base + nextLine;
          }
        }
      }
    }
    if (variantUrl) {
      m3u8Url = variantUrl;
      try {
        m3u8Text = await fetchHttpText(m3u8Url);
      } catch (e) {
        return false;
      }
    }
  }

  // Parse segments, init maps, and discontinuities
  const baseUrl = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
  const lines = m3u8Text.split(/\r?\n/);
  const segments = [];
  let currentTime = 0;
  let currentDuration = 10;
  let currentInitMap = null;
  let pendingDiscontinuity = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('#EXT-X-MAP:')) {
      const uriMatch = trimmed.match(/URI="([^"]+)"/i);
      if (uriMatch) {
        const rawUri = uriMatch[1];
        const fullUri = rawUri.startsWith('http') ? rawUri : baseUrl + rawUri;
        currentInitMap = trimmed.replace(`URI="${rawUri}"`, `URI="${fullUri}"`);
      } else {
        currentInitMap = trimmed;
      }
    } else if (trimmed.startsWith('#EXT-X-DISCONTINUITY')) {
      pendingDiscontinuity = true;
    } else if (trimmed.startsWith('#EXTINF:')) {
      const durStr = trimmed.substring(8).split(',')[0].trim();
      currentDuration = parseFloat(durStr) || 10;
    } else if (!trimmed.startsWith('#')) {
      const fullUrl = trimmed.startsWith('http') ? trimmed : baseUrl + trimmed;
      segments.push({
        url: fullUrl,
        duration: currentDuration,
        startTime: currentTime,
        endTime: currentTime + currentDuration,
        initMap: currentInitMap,
        discontinuity: pendingDiscontinuity
      });
      pendingDiscontinuity = false;
      currentTime += currentDuration;
    }
  }

  if (segments.length === 0) {
    broadcast({ type: 'stderr', text: `⚠ [Native HLS] No media segments found in manifest.\n` });
    return false;
  }

  const startSec = opts.startTime ? hmsToSecs(opts.startTime) : 0;
  const endSec = opts.endTime ? hmsToSecs(opts.endTime, true) : currentTime;
  const clipDuration = (endSec > startSec) ? (endSec - startSec) : 0;

  const slicedSegs = segments.filter(s => s.endTime >= startSec && s.startTime <= endSec);
  if (slicedSegs.length === 0) {
    broadcast({ type: 'stderr', text: `⚠ [Native HLS] No segments match the requested time range.\n` });
    return false;
  }

  const leadOffset = Math.max(0, startSec - slicedSegs[0].startTime);
  broadcast({
    type: 'stdout',
    text: `✔ [Native HLS] Sliced ${slicedSegs.length} fragments (${(slicedSegs.reduce((a, b) => a + b.duration, 0) / 3600).toFixed(2)} hrs).\n`
  });

  const outDir = opts.outputDir || process.cwd();
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // Sweep any old interrupted temp directories
  await sweepStaleTempFolders(outDir);

  const workDir = path.join(outDir, `.temp_m3u8_native_${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  const downloadTasks = [];
  const initMapReplacements = new Map();
  let initMapCounter = 0;

  for (const s of slicedSegs) {
    if (s.initMap && !initMapReplacements.has(s.initMap)) {
      const uriMatch = s.initMap.match(/URI="([^"]+)"/i);
      if (uriMatch) {
        const rawUri = uriMatch[1];
        const fullUri = rawUri.startsWith('http') ? rawUri : baseUrl + rawUri;
        const localInitName = `init_${initMapCounter++}.mp4`;
        const localInitPath = path.join(workDir, localInitName);
        downloadTasks.push({ url: fullUri, dest: localInitPath });
        initMapReplacements.set(s.initMap, s.initMap.replace(`URI="${fullUri}"`, `URI="${localInitName}"`));
      }
    }
  }

  for (let idx = 0; idx < slicedSegs.length; idx++) {
    const s = slicedSegs[idx];
    const isTs = s.url.includes('.ts');
    const localChunkName = `chunk_${String(idx).padStart(5, '0')}${isTs ? '.ts' : '.mp4'}`;
    const localChunkPath = path.join(workDir, localChunkName);
    s.localChunkName = localChunkName;
    downloadTasks.push({ url: s.url, dest: localChunkPath });
  }

  const hasInitMaps = slicedSegs.some(s => !!s.initMap);
  const hlsVersion = hasInitMaps ? '6' : '3';
  let customM3u8 = `#EXTM3U\n#EXT-X-VERSION:${hlsVersion}\n#EXT-X-TARGETDURATION:15\n`;
  let lastInitMap = null;

  for (let idx = 0; idx < slicedSegs.length; idx++) {
    const s = slicedSegs[idx];
    if (s.initMap && s.initMap !== lastInitMap) {
      const replacedMap = initMapReplacements.get(s.initMap) || s.initMap;
      customM3u8 += `${replacedMap}\n`;
      lastInitMap = s.initMap;
    }
    if (s.discontinuity && idx > 0) {
      customM3u8 += `#EXT-X-DISCONTINUITY\n`;
    }
    customM3u8 += `#EXTINF:${s.duration.toFixed(3)},\n${s.localChunkName}\n`;
  }
  customM3u8 += '#EXT-X-ENDLIST\n';

  const manifestPath = path.join(workDir, 'local.m3u8');
  fs.writeFileSync(manifestPath, customM3u8, 'utf8');

  const { setMaxListeners } = require('events');
  const abortController = new AbortController();
  try { setMaxListeners(0, abortController.signal); } catch (_) {}

  const mockPid = -(Math.floor(Math.random() * 100000) + 1000);
  const mockProc = {
    _isKilledByUser: false,
    kill: () => {
      mockProc._isKilledByUser = true;
      try { abortController.abort(); } catch (_) {}
    }
  };
  activeProcs.set(mockPid, mockProc);
  broadcast({ type: 'pid', pid: mockPid });

  const http = require('http');
  const https = require('https');

  const fetchChunk = (chunkUrl, dest) => fetchToFile(chunkUrl, dest, { signal: abortController.signal, stopped: () => mockProc._isKilledByUser });

  const executing = new Set();
  const concurrency = 15;
  let downloadedCount = 0;
  let lastPercent = -1;
  const total = downloadTasks.length;

  try {
    for (const task of downloadTasks) {
      if (mockProc._isKilledByUser || abortController.signal.aborted) throw new Error('Stopped by user');
      if (fs.existsSync(task.dest) && fs.statSync(task.dest).size > 0) {
        downloadedCount++;
        continue;
      }
      const p = fetchChunk(task.url, task.dest).then(() => {
        executing.delete(p);
        downloadedCount++;
        const percent = ((downloadedCount / total) * 100).toFixed(1);
        if (percent !== lastPercent) {
          broadcast({ type: 'stdout', text: `\r[download] ${percent}% (${downloadedCount}/${total} fragments)` });
          lastPercent = percent;
        }
      });
      p.catch(() => {});
      executing.add(p);
      if (executing.size >= concurrency) {
        await Promise.race(executing);
      }
    }
    await Promise.all(executing);
  } catch (err) {
    activeProcs.delete(mockPid);
    mockProc.kill();
    await cleanupDir(workDir);
    if (mockProc._isKilledByUser || abortController.signal.aborted) {
      broadcast({ type: 'stdout', text: `\n⏹ [Native HLS] Process stopped by user.\n` });
      if (!opts.suppressExit) broadcast({ type: 'exit', code: null });
      return 'STOPPED';
    }
    broadcast({ type: 'stderr', text: `\n⚠ [Native HLS] Fragment download error: ${err.message}. Falling back to standard runner.\n` });
    return false;
  }
  activeProcs.delete(mockPid);

  broadcast({ type: 'stdout', text: `\n▶ [Native HLS] All fragments downloaded. Processing output...\n` });

  const ffmpegArgs = [
    '-y',
    '-allowed_extensions', 'ALL',
    '-protocol_whitelist', 'file,crypto,data',
    '-fflags', '+genpts+discardcorrupt+igndts'
  ];
  if (leadOffset > 0.05) {
    ffmpegArgs.push('-ss', String(leadOffset));
  }
  ffmpegArgs.push('-i', manifestPath);

  if (clipDuration > 0) {
    ffmpegArgs.push('-t', String(clipDuration));
  }

  ffmpegArgs.push(...getFfmpegEncodeArgs(opts));
  if (metadataArgs && metadataArgs.length > 0) {
    ffmpegArgs.push(...metadataArgs);
  }

  const finalDest = path.isAbsolute(output) ? output : path.join(outDir, output);
  ffmpegArgs.push('-avoid_negative_ts', 'make_zero', finalDest);

  let wasKilled = false;
  const code = await new Promise((resolve) => {
    const proc = spawn(ffmpeg, ffmpegArgs, { cwd: outDir });
    activeProcs.set(proc.pid, proc);
    broadcast({ type: 'pid', pid: proc.pid });
    proc.stderr.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));
    proc.stdout.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));
    proc.on('close', (c) => {
      if (proc._isKilledByUser) wasKilled = true;
      activeProcs.delete(proc.pid);
      resolve(c);
    });
  });

  await cleanupDir(workDir);

  if (wasKilled) {
    try { if (fs.existsSync(finalDest)) fs.unlinkSync(finalDest); } catch (e) { }
    broadcast({ type: 'stdout', text: `\n⏹ [Native HLS] Process stopped by user.\n` });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: null });
    return 'STOPPED';
  }

  if (code === 0 && fs.existsSync(finalDest) && fs.statSync(finalDest).size > 1000) {
    broadcast({ type: 'stdout', text: `\n✔ [Native HLS] Stream successfully downloaded and saved to: ${finalDest}\n` });
    return true;
  }
  return false;
}

// 4. M3U8 Downloader
// ffmpeg skips a playlist segment whose connection drops and still exits 0. Returns () => "something was skipped".
function watchForGaps(child, broadcast) {
  let gap = false;
  child.stderr.on('data', (d) => {
    if (gap || !/Stream ends prematurely|Failed to open segment/i.test(String(d))) return;
    gap = true;
    broadcast({ type: 'error', text: 'The connection dropped and ffmpeg skipped that piece, so this video has a gap. Run it again, or turn on Native HLS, which retries each piece.\n' });
  });
  return () => gap;
}

async function downloadSingleM3u8(url, opts, ffmpeg, broadcast, itemIndex = 0, totalItems = 1, usedFilenames = null) {
  url = sanitizeStreamUrl(url);
  let customBase = null;
  if (totalItems === 1) {
    customBase = opts.customFilename ? sanitizeFilename(path.basename(opts.customFilename, path.extname(opts.customFilename))) : null;
  } else if (itemIndex === 0 && opts.userEditedTitle && opts.customFilename) {
    customBase = sanitizeFilename(path.basename(opts.customFilename, path.extname(opts.customFilename)));
  }

  if ((opts.twitchSubOnly === true || opts.twitchSubOnly === 'true') && isTwitchVodUrl(url)) {
    try {
      const subRes = await resolveTwitchSubOnlyVod(url, opts);
      if (subRes && subRes.success) {
        broadcast({ type: 'stdout', text: `✔ [Twitch Sub-Only] Resolved sub-only stream: "${subRes.metadata.title}" (${subRes.bestQuality})\n` });
        url = subRes.bestUrl;
        if (!customBase && subRes.metadata.suggestedFilename) {
          customBase = sanitizeFilename(path.basename(subRes.metadata.suggestedFilename, path.extname(subRes.metadata.suggestedFilename)));
        }
      } else if (subRes && !subRes.notSubOnly && subRes.error) {
        broadcast({ type: 'stdout', text: `⚠ [Twitch Sub-Only] Notice: ${subRes.error}. Proceeding with standard download...\n` });
      }
    } catch (e) { }
  }

  if ((opts.twitchSubOnly === true || opts.twitchSubOnly === 'true') && isKickVodUrl(url)) {
    try {
      broadcast({ type: 'stdout', text: `▶ [Kick VOD] Resolving Kick VOD to direct M3U8...\n` });
      const kickRes = await resolveKickVod(url, opts);
      if (kickRes && kickRes.success) {
        broadcast({ type: 'stdout', text: `✔ [Kick VOD] Resolved: "${kickRes.title}"\n` });
        url = kickRes.m3u8Url;
        if (!customBase && kickRes.title) {
          customBase = sanitizeFilename(kickRes.title);
        }
      }
    } catch (e) { }
  }

  let metadataArgs = [];
  const isAutoTitle = opts.autoTitle === true || opts.autoTitle === 'true';
  if (isAutoTitle) {
    try {
      let meta = null;
      const channelParam = (totalItems > 1) ? '' : (opts.twitchChannel || '');
      if (isKickM3u8Url(url) || isKickVodUrl(url) || (channelParam && isKickM3u8Url(url))) {
        meta = await resolveKickM3u8Metadata({
          url,
          channel: channelParam,
          container: opts.container || 'mp4'
        });
      }
      if (!meta) {
        meta = await resolveTwitchVodMetadata({
          url,
          channel: channelParam,
          container: opts.container || 'mp4'
        });
      }

      if (meta && (meta.title || meta.channel || meta.streamId)) {
        if (opts.rawTitle && (totalItems === 1 || (itemIndex === 0 && opts.userEditedTitle))) {
          meta.title = opts.rawTitle;
        }
        if (meta.channel) {
          const gameStr = meta.gameName ? ` [${meta.gameName}]` : '';
          const titleStr = meta.title ? ` "${meta.title}"` : '';
          broadcast({ type: 'stdout', text: `▶ [Twitch Metadata] Channel: ${meta.displayName || meta.channel}${titleStr}${gameStr}\n` });
          if (meta.twitchTracker?.channel) {
            const tt = meta.twitchTracker.channel;
            broadcast({ type: 'stdout', text: `▶ [TwitchTracker] Rank: #${tt.rank || 'N/A'} | Avg Viewers: ${tt.avgViewers || 'N/A'} | 30d Hours: ${tt.hoursWatched ? Math.round(tt.hoursWatched) : 'N/A'}h\n` });
          }
        }
        if (!customBase && meta.suggestedFilename) {
          customBase = sanitizeFilename(path.basename(meta.suggestedFilename, path.extname(meta.suggestedFilename)));
        }

        // Live broadcast to renderer so UI auto-name card updates for each link in real time
        broadcast({
          type: 'm3u8-meta',
          meta,
          index: itemIndex,
          total: totalItems,
          url
        });

        metadataArgs = getFfmpegMetadataArgs(meta);
        if (metadataArgs.length > 0) {
          const artistStr = meta.displayName || meta.channel || 'N/A';
          const ttUrl = meta.twitchTrackerUrl || 'N/A';
          broadcast({ type: 'stdout', text: `▶ [Metadata Embedded] Title: "${meta.title || 'N/A'}" | Artist: "${artistStr}" | Comment: "${ttUrl}"\n` });
        }
      }
    } catch (e) { }
  }

  const fallbackPrefix = (totalItems > 1) ? `download_${itemIndex + 1}_${Date.now()}` : `download_${Date.now()}`;
  const baseName = sanitizeFilename(customBase || fallbackPrefix);
  const ext = opts.container || 'mp4';
  let output;
  if (opts.startTime || opts.endTime) {
    const startTag = opts.startTime ? opts.startTime.replace(/:/g, '.') : '0';
    const endTag = opts.endTime ? opts.endTime.replace(/:/g, '.') : 'end';
    output = `${baseName}_[${startTag}-${endTag}].${ext}`;
  } else {
    output = `${baseName}.${ext}`;
  }

  // Deduplicate filename if already used in this batch or if exists on disk
  const outDir = opts.outputDir || process.cwd();
  if (usedFilenames) {
    let candidate = output;
    let counter = 1;
    const nameWithoutExt = output.endsWith('.' + ext) ? output.slice(0, -(ext.length + 1)) : output;
    while (usedFilenames.has(candidate.toLowerCase()) || fs.existsSync(path.join(outDir, candidate))) {
      candidate = `${nameWithoutExt}_${counter}.${ext}`;
      counter++;
    }
    output = candidate;
    usedFilenames.add(output.toLowerCase());
  }

  const isNativeHls = opts.nativeHls === true || opts.nativeHls === 'true';
  if (isNativeHls && url.startsWith('http') && !opts._fallbackStandard) {
    const ok = await downloadDirectM3u8Native(url, opts, ffmpeg, metadataArgs, output, broadcast);
    if (ok === 'STOPPED') return 'STOPPED';
    if (ok) return 0;
    broadcast({ type: 'stdout', text: `\n[Native HLS] Falling back to direct FFmpeg runner...\n\n` });
  }

  if (opts.autoRepair && url.startsWith('http')) {
    broadcast({ type: 'stdout', text: '▶ [Auto-Repair] Fetching M3U8 manifest...\n' });
    try {
      const { text: manifest, url: manifestUrl } = await fetchText(url);

      const lines = manifest.split('\n');
      const parts = [];
      let currentPart = [];
      const baseUrl = manifestUrl.substring(0, manifestUrl.lastIndexOf('/') + 1);

      for (let line of lines) {
        line = line.trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-MAP:URI=')) {
          if (currentPart.length > 0 && currentPart.some(l => l.endsWith('.mp4') || l.endsWith('.ts'))) {
            parts.push(currentPart);
          }
          currentPart = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:10'];
          let mapUrl = line.split('"')[1];
          if (!mapUrl.startsWith('http')) mapUrl = baseUrl + mapUrl;
          currentPart.push(`#EXT-X-MAP:URI="${mapUrl}"`);
          continue;
        }

        if (line.match(/^[0-9a-zA-Z\-_]+(\.mp4|\.ts)/) && !line.startsWith('http')) {
          currentPart.push(baseUrl + line);
        } else {
          if (currentPart.length > 0 && !line.startsWith('#EXTM3U') && !line.startsWith('#EXT-X-VERSION') && !line.startsWith('#EXT-X-TARGETDURATION')) {
            currentPart.push(line);
          }
        }
      }
      if (currentPart.length > 0) parts.push(currentPart);

      if (parts.length > 1) {
        broadcast({ type: 'stdout', text: `▶ [Auto-Repair] Found mid-stream resets. Sliced into ${parts.length} parts.\n` });
        const partFiles = [];
        const tempFiles = [];

        for (let i = 0; i < parts.length; i++) {
          const partM3u8 = path.join(opts.outputDir, `part_${Date.now()}_${i}.m3u8`);
          const partMp4 = path.join(opts.outputDir, `part_${Date.now()}_${i}.mp4`);
          partFiles.push(partMp4);
          tempFiles.push(partM3u8, partMp4);

          broadcast({ type: 'stdout', text: `\n▶ [Auto-Repair] Downloading Part ${i + 1}/${parts.length}...\n` });
          // ffmpeg does not retry a dropped segment, so fetch them ourselves first
          const segDir = path.join(opts.outputDir, `.part_${Date.now()}_${i}`);
          let partLines = parts[i], isLocal = false;
          if (!partLines.some(l => l.startsWith('#EXT-X-BYTERANGE') || l.startsWith('#EXT-X-KEY'))) {
            try {
              partLines = await localizePlaylist(partLines, segDir, { stopped: () => opts._isAborted });
              isLocal = true;
            } catch (e) {
              broadcast({ type: 'stdout', text: `⚠ [Auto-Repair] Could not save the segments first (${e.message}); ffmpeg will stream them.\n` });
            }
          }
          fs.writeFileSync(partM3u8, partLines.join('\n'));
          const pArgs = ['-y', '-hwaccel', 'auto'];
          if (!isLocal && opts.cookiesPath && fs.existsSync(opts.cookiesPath)) pArgs.push('-cookies', `file ${opts.cookiesPath.replace(/\\/g, '/')}`);
          pArgs.push('-allowed_extensions', 'ALL', '-protocol_whitelist', 'file,http,https,tcp,tls,crypto');
          pArgs.push('-i', partM3u8, '-c', 'copy', partMp4);

          const code = await new Promise((resolve) => {
            const child = spawnRunner(ffmpeg, pArgs, { ...opts, suppressExit: true }, broadcast);
            if (!child) return resolve(1);
            const hasGap = watchForGaps(child, broadcast);
            child.on('close', c => resolve(c === 0 && hasGap() ? 1 : c));
          });
          fs.rmSync(segDir, { recursive: true, force: true });

          if (code !== 0) {
            broadcast({ type: 'error', text: `Failed downloading part ${i + 1}.\n` });
            return code;
          }
        }

        broadcast({ type: 'stdout', text: `\n▶ [Auto-Repair] Concatenating parts into final video...\n` });
        const concatList = path.join(opts.outputDir, `concat_${Date.now()}.txt`);
        fs.writeFileSync(concatList, partFiles.map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
        tempFiles.push(concatList);

        let finalArgs = ['-y', '-hwaccel', 'auto', '-f', 'concat', '-safe', '0', '-i', concatList];
        if (opts.startTime) finalArgs.push('-ss', opts.startTime);
        if (opts.endTime) finalArgs.push('-to', opts.endTime);
        finalArgs.push(...getFfmpegEncodeArgs(opts));
        if (metadataArgs.length > 0) finalArgs.push(...metadataArgs);
        finalArgs.push('-max_muxing_queue_size', '4096', '-ignore_unknown', output);

        const finalCode = await new Promise((resolve) => {
          const child = spawnRunner(ffmpeg, finalArgs, { ...opts, suppressExit: true }, broadcast);
          if (!child) resolve(1);
          else child.on('close', resolve);
        });

        broadcast({ type: 'stdout', text: `\n▶ [Auto-Repair] Cleaning up temporary files...\n` });
        for (const f of tempFiles) {
          try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { }
        }

        return finalCode;
      } else {
        broadcast({ type: 'stdout', text: `▶ [Auto-Repair] No mid-stream resets found. Proceeding normally...\n\n` });
      }
    } catch (err) {
      broadcast({ type: 'stdout', text: `▶ [Auto-Repair] Failed to fetch/parse M3U8: ${err.message}. Proceeding normally...\n\n` });
    }
  }

  let args = ['-y', '-hwaccel', 'auto'];

  if (opts.ignoreSsl === true || opts.ignoreSsl === 'true' || opts.ignoreSsl === 'y') {
    args.push('-tls_verify', '0');
  }

  if (url.startsWith('http')) {
    args.push(
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '60',
      '-reconnect_on_http_error', '4xx,5xx',
      '-reconnect_on_network_error', '1',
      '-rw_timeout', '30000000'
    );
  }

  if (opts.cookiesPath && fs.existsSync(opts.cookiesPath)) {
    args.push('-cookies', `file ${opts.cookiesPath.replace(/\\/g, '/')}`);
  }

  // Resilience flags for HLS streams with mid-stream init segments / discontinuities
  args.push('-fflags', '+genpts+discardcorrupt+igndts');
  args.push('-err_detect', 'ignore_err');
  args.push('-analyzeduration', '100000000');  // 100s — give ffmpeg time to understand complex streams
  args.push('-probesize', '100000000');         // 100MB — probe enough data to detect all stream params

  if (opts.startTime) args.push('-ss', opts.startTime);
  if (opts.endTime) args.push('-to', opts.endTime);

  // If local file, allow all extensions
  if (!url.startsWith('http')) {
    args.push('-allowed_extensions', 'ALL', '-protocol_whitelist', 'file,http,https,tcp,tls,crypto');
  }

  args.push('-i', url);

  args.push(...getFfmpegEncodeArgs(opts));

  if (opts.startTime || opts.endTime) {
    args.push('-avoid_negative_ts', 'make_zero');
  }

  if (metadataArgs.length > 0) {
    args.push(...metadataArgs);
  }

  args.push('-max_muxing_queue_size', '4096', '-ignore_unknown', output);

  return new Promise((resolve) => {
    const child = spawnRunner(ffmpeg, args, { ...opts, suppressExit: true }, broadcast);
    const hasGap = child && /\.m3u8(\?|$)/i.test(url) ? watchForGaps(child, broadcast) : () => false;
    if (!child) resolve(1);
    else child.on('close', async (c) => {
      if (child._isKilledByUser || opts._isAborted) resolve('STOPPED');
      else {
        if (opts._isPaused) {
          await new Promise(res => {
            const check = setInterval(() => {
              if (!opts._isPaused || child._isKilledByUser || opts._isAborted) {
                clearInterval(check);
                res();
              }
            }, 200);
          });
        }
        resolve(child._isKilledByUser || opts._isAborted ? 'STOPPED' : (c === 0 && hasGap() ? 1 : c));
      }
    });
  });
}

async function runM3u8(opts, broadcast) {
  if (opts.installFfmpeg) await ensureFfmpeg(opts.ffmpegVersion, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  const ffmpeg = getFfmpegPath();
  opts.outputDir = opts.outputDir || process.cwd();
  opts._isPaused = false;
  opts._isAborted = false;

  const urls = (opts.urls && Array.isArray(opts.urls) && opts.urls.length > 0)
    ? opts.urls
    : (opts.url ? [opts.url] : []);

  if (urls.length === 0) {
    broadcast({ type: 'error', text: 'No M3U8 URLs provided.\n' });
    if (!opts.suppressExit) broadcast({ type: 'exit', code: 1 });
    return;
  }

  const usedFilenames = new Set();
  let lastCode = 0;
  for (let i = 0; i < urls.length; i++) {
    if (opts._isAborted) {
      if (!opts.suppressExit) broadcast({ type: 'exit', code: null });
      return;
    }
    if (opts._isPaused) {
      broadcast({ type: 'stdout', text: `\n[M3U8] Paused. Waiting to resume...\n` });
      await new Promise(resolve => {
        const check = setInterval(() => {
          if (!opts._isPaused || opts._isAborted) {
            clearInterval(check);
            resolve();
          }
        }, 200);
      });
      if (opts._isAborted) {
        if (!opts.suppressExit) broadcast({ type: 'exit', code: null });
        return;
      }
    }

    const currentUrl = urls[i];
    if (urls.length > 1) {
      broadcast({ type: 'stdout', text: `\n▶ [${i + 1}/${urls.length}] Starting download: ${currentUrl}\n` });
    }
    lastCode = await downloadSingleM3u8(currentUrl, opts, ffmpeg, broadcast, i, urls.length, usedFilenames);
    if (lastCode === 'STOPPED' || opts._isAborted) {
      if (!opts.suppressExit) broadcast({ type: 'exit', code: null });
      return;
    }
    if (urls.length > 1) {
      if (lastCode === 0) {
        broadcast({ type: 'stdout', text: `\n✔ [${i + 1}/${urls.length}] Finished download: ${currentUrl}\n` });
      } else {
        broadcast({ type: 'stdout', text: `\n✖ [${i + 1}/${urls.length}] Download failed (exit code ${lastCode}): ${currentUrl}\n` });
      }
    }
  }

  if (!opts.suppressExit) {
    broadcast({ type: 'exit', code: lastCode });
  }
}

// 5. gallery-dl (Python script port to CLI)
async function runGalleryDl(opts, broadcast) {
  const { getGallerydlPath, ensureGallerydl } = require('./ensure-gallerydl');
  await ensureGallerydl(true, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  const bin = getGallerydlPath();

  const urls = (opts.urls && Array.isArray(opts.urls) && opts.urls.length > 0)
    ? opts.urls
    : (opts.url ? [opts.url] : []);

  const args = [...urls];
  if (opts.cookiesPath && fs.existsSync(opts.cookiesPath)) args.push('--cookies', opts.cookiesPath);
  if (opts.filetypes && opts.filetypes.trim().toLowerCase() !== 'all') {
    args.push('--filter', `extension in (${opts.filetypes.split(',').map(s => `'${s.trim()}'`).join(',')})`);
  }
  if (opts.metadata) args.push('--write-metadata');

  spawnRunner(bin, args, opts, broadcast);
}

// 6. Splitter
// Stream copy writes every part straight to the output folder (no temp files), so the peak
// is the selected parts' share of the source. Parts start on a keyframe and the container
// adds some overhead, so pad 5% plus a small fixed margin.
const SPLIT_SPACE_MARGIN = 64 * 1024 * 1024;
function splitSpaceNeeded(sourceBytes, partsTotal, partsSelected) {
  return Math.ceil(sourceBytes * (partsSelected / partsTotal) * 1.05) + SPLIT_SPACE_MARGIN;
}
async function freeBytes(dir) {
  try {
    const st = await fs.promises.statfs(dir);
    return st.bavail * st.bsize;
  } catch (_) {
    return null; // can't tell (e.g. unsupported filesystem): don't block the split
  }
}

async function runSplitter(opts, broadcast) {
  if (opts.installFfmpeg) await ensureFfmpeg(opts.ffmpegVersion, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  const ffmpeg = getFfmpegPath();

  const ext = path.extname(opts.file);
  const base = path.basename(opts.file, ext);
  const outDir = opts.outputDir || path.dirname(opts.file);
  const parts = parseInt(opts.parts) || 2;

  let partsToSaveSet = new Set();
  if (typeof opts.partsToSave === 'string' && opts.partsToSave.trim()) {
    const tokens = opts.partsToSave.split(',').map(s => s.trim()).filter(Boolean);
    for (const t of tokens) {
      if (t.includes('-')) {
        let [s, e] = t.split('-').map(Number);
        if (s && e && s <= e) {
          for (let i = s; i <= e; i++) partsToSaveSet.add(i - 1);
        }
      } else {
        const n = parseInt(t);
        if (n && n > 0) partsToSaveSet.add(n - 1);
      }
    }
  }

  if (partsToSaveSet.size === 0) {
    for (let i = 0; i < parts; i++) partsToSaveSet.add(i);
  }

  const savedPartsList = Array.from(partsToSaveSet).map(i => i + 1).sort((a, b) => a - b).join(', ');
  broadcast({ type: 'stdout', text: `Splitting ${base}${ext} into ${parts} parts (saving parts: ${savedPartsList})...\n` });

  // Note: a real splitter needs ffprobe to get duration, then ffmpeg -ss -t.
  // We'll write a simple script wrapper later or do it inline here.
  // For simplicity:
  const ffprobe = path.join(path.dirname(ffmpeg), os.platform() === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  const { exec } = require('child_process');
  const duration = await new Promise((resolve) => {
    exec(`"${ffprobe}" -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${opts.file}"`, { encoding: 'utf-8' }, (err, stdout) => {
      resolve(parseFloat((stdout || '').trim()));
    });
  });

  if (isNaN(duration)) {
    broadcast({ type: 'error', text: 'Could not determine video duration.\n' });
    broadcast({ type: 'exit', code: 1 });
    return;
  }

  const partDuration = duration / parts;

  let splitTimestamps = [];
  const fmt = (s) => {
    const h = Math.floor(s / 3600).toString().padStart(2, '0');
    const m = Math.floor((s % 3600) / 60).toString().padStart(2, '0');
    const sec = Math.floor(s % 60).toString().padStart(2, '0');
    return `${h}:${m}:${sec}`;
  };

  for (let i = 0; i < parts; i++) {
    const start = i * partDuration;
    const end = (i === parts - 1) ? duration : (start + partDuration);
    splitTimestamps.push(`${fmt(start)} - ${fmt(end)} Part ${i + 1}`);
  }

  // Check there is room for the parts we are about to write before touching anything.
  let sourceBytes = 0;
  try { sourceBytes = fs.statSync(opts.file).size; } catch (_) {}
  const needed = splitSpaceNeeded(sourceBytes, parts, partsToSaveSet.size);
  const free = await freeBytes(outDir);
  if (free !== null) {
    broadcast({ type: 'stdout', text: `[Splitter] Space check: need about ${formatBytes(needed)} for ${partsToSaveSet.size} of ${parts} part(s), ${formatBytes(free)} free on the output drive.\n` });
    if (free < needed && !opts.ignoreLowSpace) {
      broadcast({ type: 'low-space', needed: formatBytes(needed), free: formatBytes(free) }); // the UI offers Continue Anyway
      broadcast({ type: 'error', text: `Not enough free space in "${outDir}": need about ${formatBytes(needed)}, only ${formatBytes(free)} free. Free up ${formatBytes(needed - free)} or pick another output folder.\n` });
      broadcast({ type: 'exit', code: 1 });
      return;
    }
  }

  require('fs').writeFileSync(path.join(outDir, `${base}.txt`), splitTimestamps.join('\n'));
  broadcast({ type: 'stdout', text: `\nCreated timestamp file: ${base}.txt\n` });

  let success = true;

  opts._isPaused = false;
  opts._isAborted = false;

  // Sequential split to avoid overwhelming system
  for (let i = 0; i < parts; i++) {
    if (!partsToSaveSet.has(i)) continue;

    if (opts._isAborted) {
      broadcast({ type: 'exit', code: null });
      return;
    }
    if (opts._isPaused) {
      broadcast({ type: 'stdout', text: `\n[Splitter] Paused. Waiting to resume...\n` });
      await new Promise(resolve => {
        const check = setInterval(() => {
          if (!opts._isPaused || opts._isAborted) {
            clearInterval(check);
            resolve();
          }
        }, 200);
      });
      if (opts._isAborted) {
        broadcast({ type: 'exit', code: null });
        return;
      }
    }

    // Re-check before each part: other downloads may be filling the drive meanwhile.
    const partNeeded = splitSpaceNeeded(sourceBytes, parts, 1);
    const freeNow = await freeBytes(outDir);
    if (!opts.ignoreLowSpace && freeNow !== null && freeNow < partNeeded) {
      broadcast({ type: 'error', text: `Stopped before part ${i + 1}: only ${formatBytes(freeNow)} free, need about ${formatBytes(partNeeded)} for it. Parts already written are kept.\n` });
      broadcast({ type: 'exit', code: 1 });
      return;
    }

    const start = i * partDuration;
    const output = path.join(outDir, `${base}_part${i + 1}${opts.containerFormat ? '.' + opts.containerFormat : ext}`);

    broadcast({ type: 'stdout', text: `Extracting part ${i + 1}/${parts} [start: ${start.toFixed(2)}s, duration: ${partDuration.toFixed(2)}s]\n` });

    const args = ['-y', '-i', opts.file, '-ss', String(start), '-t', String(partDuration), '-c', 'copy', output];
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], env: baseEnv });
    child.opts = opts;
    activeProcs.set(child.pid, child);
    broadcast({ type: 'pid', pid: child.pid });
    if (opts._isPaused) {
      pauseProcess(child.pid);
    }

    child.stderr.on('data', (data) => {
      broadcast({ type: 'stderr', text: data.toString() });
    });

    await new Promise(resolve => {
      child.on('close', async (code) => {
        activeProcs.delete(child.pid);
        if (child._isKilledByUser || opts._isAborted) {
          success = false;
          resolve();
          return;
        }
        if (opts._isPaused) {
          await new Promise(res => {
            const check = setInterval(() => {
              if (!opts._isPaused || child._isKilledByUser || opts._isAborted) {
                clearInterval(check);
                res();
              }
            }, 200);
          });
        }
        if (code !== 0) success = false;
        resolve();
      });
    });

    if (child._isKilledByUser || opts._isAborted) {
      broadcast({ type: 'exit', code: null });
      return;
    }

    if (!success) break;
  }

  broadcast({ type: 'stdout', text: success ? '\nDone.\n' : '\nFailed.\n' });
  broadcast({ type: 'exit', code: success ? 0 : 1 });
}

function probeMediaFile(ffprobePath, filePath) {
  try {
    const stdout = require('child_process').execFileSync(
      ffprobePath,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { encoding: 'utf-8', windowsHide: true, maxBuffer: 15 * 1024 * 1024 }
    );
    const data = JSON.parse(stdout);
    const streams = Array.isArray(data.streams) ? data.streams : [];
    const format = data.format || {};
    let fileSize = 0;
    try {
      fileSize = fs.statSync(filePath).size;
    } catch (_) {
      fileSize = parseInt(format.size, 10) || 0;
    }
    const duration = parseFloat(format.duration || '0') || 0;

    const videoStreams = streams.filter(s => s.codec_type === 'video');
    const isCoverArt = (s) => {
      if (s.disposition && (s.disposition.attached_pic || s.disposition.timed_thumbnails)) return true;
      if ((s.codec_name === 'mjpeg' || s.codec_name === 'png') && videoStreams.length > 1) {
        return videoStreams.some(other => other !== s && !other.disposition?.attached_pic && other.codec_name !== 'mjpeg' && other.codec_name !== 'png');
      }
      return false;
    };

    const primaryVideo = videoStreams.find(s => !isCoverArt(s)) || videoStreams[0] || null;
    const attachedPics = videoStreams.filter(s => isCoverArt(s));
    const audioStreams = streams.filter(s => s.codec_type === 'audio');
    const primaryAudio = audioStreams[0] || null;
    const subtitleStreams = streams.filter(s => s.codec_type === 'subtitle');

    return {
      filePath,
      size: fileSize,
      duration,
      streams,
      videoStreams,
      primaryVideo,
      attachedPics,
      audioStreams,
      primaryAudio,
      subtitleStreams,
      hasThumbnail: attachedPics.length > 0
    };
  } catch (err) {
    let fileSize = 0;
    try { fileSize = fs.statSync(filePath).size; } catch (_) {}
    return {
      filePath,
      size: fileSize,
      duration: 0,
      streams: [],
      videoStreams: [],
      primaryVideo: null,
      attachedPics: [],
      audioStreams: [],
      primaryAudio: null,
      subtitleStreams: [],
      hasThumbnail: false,
      error: err.message
    };
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0 || isNaN(bytes)) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2) + ' ' + units[i];
}

function formatDurationSec(s) {
  if (isNaN(s) || s < 0) return '00:00:00';
  const h = Math.floor(s / 3600).toString().padStart(2, '0');
  const m = Math.floor((s % 3600) / 60).toString().padStart(2, '0');
  const sec = Math.floor(s % 60).toString().padStart(2, '0');
  return `${h}:${m}:${sec}`;
}

async function checkConcatFiles(opts) {
  try {
    if (opts.installFfmpeg) await ensureFfmpeg(opts.ffmpegVersion);
    const ffmpeg = getFfmpegPath();
    let ffprobe = getFfprobePath();
    if (!fs.existsSync(ffprobe)) {
      const fallbackProbe = path.join(path.dirname(ffmpeg), os.platform() === 'win32' ? 'ffprobe.exe' : 'ffprobe');
      if (fs.existsSync(fallbackProbe)) ffprobe = fallbackProbe;
    }

    if (!opts.files || !Array.isArray(opts.files) || opts.files.length < 2) {
      return {
        success: false,
        error: 'Please select at least 2 video files to check.'
      };
    }

    let fileInfos = [];
    let totalInputBytes = 0;
    let totalExpectedDuration = 0;
    let missingFiles = [];

    for (let i = 0; i < opts.files.length; i++) {
      const file = opts.files[i];
      if (!fs.existsSync(file)) {
        missingFiles.push(file);
        continue;
      }

      const info = probeMediaFile(ffprobe, file);
      info.index = i + 1;
      info.baseName = path.basename(file);
      info.formattedSize = formatBytes(info.size);
      info.formattedDuration = info.duration > 0 ? formatDurationSec(info.duration) : '[Unknown]';

      let fpsStr = '';
      if (info.primaryVideo?.r_frame_rate) {
        try {
          const parts = info.primaryVideo.r_frame_rate.split('/');
          const num = parseFloat(parts[0]);
          const den = parseFloat(parts[1] || '1');
          if (!isNaN(num) && !isNaN(den) && den > 0) {
            fpsStr = ` @ ${Math.round(num / den)}fps`;
          }
        } catch (_) {}
      }

      info.videoSummary = info.primaryVideo
        ? `${info.primaryVideo.codec_name} (${info.primaryVideo.width}x${info.primaryVideo.height}${fpsStr})`
        : 'None';
      info.audioSummary = info.primaryAudio
        ? `${info.primaryAudio.codec_name} (${info.primaryAudio.channels || 2}ch, ${info.primaryAudio.sample_rate || 48000}Hz)`
        : 'None';

      if (info.hasThumbnail) {
        const thumbInfo = info.attachedPics.map(t => `${t.codec_name} ${t.width}x${t.height}`).join(', ');
        info.thumbnailNotice = `Embedded thumbnail detected (${thumbInfo}) — will filter out thumbnail to preserve video stream.`;
      }

      fileInfos.push(info);
      totalInputBytes += info.size;
      totalExpectedDuration += info.duration;
    }

    if (missingFiles.length > 0) {
      return {
        success: false,
        error: `Cannot proceed: One or more input files do not exist:\n${missingFiles.join('\n')}`
      };
    }

    // Stream Compatibility Checks
    const videoCodecs = new Set(fileInfos.map(f => f.primaryVideo?.codec_name).filter(Boolean));
    const resolutions = new Set(fileInfos.map(f => f.primaryVideo ? `${f.primaryVideo.width}x${f.primaryVideo.height}` : null).filter(Boolean));
    const audioCodecs = new Set(fileInfos.map(f => f.primaryAudio?.codec_name).filter(Boolean));
    const filesWithoutAudio = fileInfos.filter(f => !f.primaryAudio);

    let warnings = [];
    if (videoCodecs.size > 1) {
      warnings.push(`Video codecs differ: ${Array.from(videoCodecs).join(' vs ')}`);
    }
    if (resolutions.size > 1) {
      warnings.push(`Resolutions differ: ${Array.from(resolutions).join(' vs ')}`);
    }
    if (audioCodecs.size > 1) {
      warnings.push(`Audio codecs differ: ${Array.from(audioCodecs).join(' vs ')}`);
    }
    if (filesWithoutAudio.length > 0 && filesWithoutAudio.length < fileInfos.length) {
      warnings.push('Audio track inconsistency: some files have audio while others do not.');
    }

    const isCompatible = warnings.length === 0;

    return {
      success: true,
      files: fileInfos.map(f => ({
        index: f.index,
        baseName: f.baseName,
        filePath: f.filePath,
        size: f.size,
        formattedSize: f.formattedSize,
        duration: f.duration,
        formattedDuration: f.formattedDuration,
        videoSummary: f.videoSummary,
        audioSummary: f.audioSummary,
        hasThumbnail: f.hasThumbnail,
        thumbnailNotice: f.thumbnailNotice || null
      })),
      totalFiles: fileInfos.length,
      totalBytes: totalInputBytes,
      formattedTotalSize: formatBytes(totalInputBytes),
      totalDuration: totalExpectedDuration,
      formattedTotalDuration: formatDurationSec(totalExpectedDuration),
      isCompatible,
      warnings,
      recommendation: isCompatible
        ? 'All files are compatible for direct stream copy merging.'
        : 'Direct stream copy may cause glitches or desync. Check "Force re-encode all videos" before merging to ensure smooth playback.'
    };
  } catch (err) {
    return {
      success: false,
      error: err.message
    };
  }
}

// 7. Concatenator
async function runConcatenator(opts, broadcast) {
  if (opts.installFfmpeg) await ensureFfmpeg(opts.ffmpegVersion, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  const ffmpeg = getFfmpegPath();
  let ffprobe = getFfprobePath();
  if (!fs.existsSync(ffprobe)) {
    const fallbackProbe = path.join(path.dirname(ffmpeg), os.platform() === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (fs.existsSync(fallbackProbe)) ffprobe = fallbackProbe;
  }

  opts._isPaused = false;
  opts._isAborted = false;

  if (!opts.files || opts.files.length < 2) {
    broadcast({ type: 'error', text: '⚠ Please select at least 2 video files to concatenate.\n' });
    broadcast({ type: 'exit', code: 1 });
    return;
  }

  opts.outputDir = opts.outputDir || path.dirname(opts.files[0]);
  if (!opts.checkOnly && !opts.output) {
    broadcast({ type: 'error', text: '⚠ Please enter an output filename.\n' });
    broadcast({ type: 'exit', code: 1 });
    return;
  }
  const outputPath = opts.output ? (path.isAbsolute(opts.output) ? opts.output : path.join(opts.outputDir, opts.output)) : '';

  broadcast({ type: 'stdout', text: `\n[Concatenator] ── Pre-flight File Analysis (${opts.files.length} files) ──\n` });

  let fileInfos = [];
  let totalInputBytes = 0;
  let totalExpectedDuration = 0;
  let timestamps = [];
  let currentTime = 0;
  let fileNotFound = false;

  for (let i = 0; i < opts.files.length; i++) {
    const file = opts.files[i];
    if (!fs.existsSync(file)) {
      broadcast({ type: 'error', text: `❌ File not found: ${file}\n` });
      fileNotFound = true;
      continue;
    }

    const info = probeMediaFile(ffprobe, file);
    info.index = i + 1;
    info.baseName = path.basename(file);
    fileInfos.push(info);

    totalInputBytes += info.size;
    totalExpectedDuration += info.duration;

    const startFmt = formatDurationSec(currentTime);
    currentTime += info.duration;
    const endFmt = formatDurationSec(currentTime);
    timestamps.push(`${startFmt} - ${endFmt} (${info.baseName})`);

    let fpsStr = '';
    if (info.primaryVideo?.r_frame_rate) {
      try {
        const parts = info.primaryVideo.r_frame_rate.split('/');
        const num = parseFloat(parts[0]);
        const den = parseFloat(parts[1] || '1');
        if (!isNaN(num) && !isNaN(den) && den > 0) {
          fpsStr = ` @ ${Math.round(num / den)}fps`;
        }
      } catch (_) {}
    }

    const vStr = info.primaryVideo
      ? `${info.primaryVideo.codec_name} (${info.primaryVideo.width}x${info.primaryVideo.height}${fpsStr})`
      : 'None';
    const aStr = info.primaryAudio
      ? `${info.primaryAudio.codec_name} (${info.primaryAudio.channels || 2}ch, ${info.primaryAudio.sample_rate || 48000}Hz)`
      : 'None';
    const durStr = info.duration > 0 ? formatDurationSec(info.duration) : '[Unknown]';

    broadcast({ type: 'stdout', text: `[Concatenator] [${i + 1}/${opts.files.length}] ${info.baseName} (${formatBytes(info.size)})\n` });
    broadcast({ type: 'stdout', text: `               Duration: ${durStr} | Video: ${vStr} | Audio: ${aStr}\n` });
    if (info.hasThumbnail) {
      const thumbInfo = info.attachedPics.map(t => `${t.codec_name} ${t.width}x${t.height}`).join(', ');
      broadcast({ type: 'stdout', text: `               [Notice] Embedded thumbnail detected (${thumbInfo}) — will filter out thumbnail to preserve video stream.\n` });
    }
  }

  if (fileNotFound) {
    broadcast({ type: 'error', text: `\n❌ Cannot proceed: One or more input files do not exist.\n` });
    broadcast({ type: 'exit', code: 1 });
    return;
  }

  broadcast({ type: 'stdout', text: `[Concatenator] Total input size: ${formatBytes(totalInputBytes)} | Expected duration: ~${formatDurationSec(totalExpectedDuration)}\n` });

  // Stream Compatibility Checks
  const videoCodecs = new Set(fileInfos.map(f => f.primaryVideo?.codec_name).filter(Boolean));
  const resolutions = new Set(fileInfos.map(f => f.primaryVideo ? `${f.primaryVideo.width}x${f.primaryVideo.height}` : null).filter(Boolean));
  const audioCodecs = new Set(fileInfos.map(f => f.primaryAudio?.codec_name).filter(Boolean));
  const filesWithoutAudio = fileInfos.filter(f => !f.primaryAudio);

  const hasIncompatibility = (
    videoCodecs.size > 1 ||
    resolutions.size > 1 ||
    audioCodecs.size > 1 ||
    (filesWithoutAudio.length > 0 && filesWithoutAudio.length < fileInfos.length)
  );

  if (!opts.forceEncode && hasIncompatibility) {
    broadcast({ type: 'stderr', text: `\n⚠ [Concatenator Warning] Mismatched video/audio properties detected across files!\n` });
    if (videoCodecs.size > 1) {
      broadcast({ type: 'stderr', text: `  - Video codecs differ: ${Array.from(videoCodecs).join(' vs ')}\n` });
    }
    if (resolutions.size > 1) {
      broadcast({ type: 'stderr', text: `  - Resolutions differ: ${Array.from(resolutions).join(' vs ')}\n` });
    }
    if (audioCodecs.size > 1) {
      broadcast({ type: 'stderr', text: `  - Audio codecs differ: ${Array.from(audioCodecs).join(' vs ')}\n` });
    }
    if (filesWithoutAudio.length > 0 && filesWithoutAudio.length < fileInfos.length) {
      broadcast({ type: 'stderr', text: `  - Audio track inconsistency: some files have audio while others do not.\n` });
    }
    broadcast({ type: 'stderr', text: `  Direct stream copy (-c copy) requires identical codecs, resolutions, and stream structures.\n` });
    broadcast({ type: 'stderr', text: `  Concatenating mismatched streams may cause freezes, desync, or missing tracks.\n` });
    broadcast({ type: 'stderr', text: `  💡 Recommendation: Check "Force re-encode all videos" to re-encode into a uniform format.\n` });
  }

  // If user only wanted to check the files
  if (opts.checkOnly) {
    if (!hasIncompatibility) {
      broadcast({ type: 'stdout', text: `\n✔ [Concatenator Checks Passed] All files are compatible for direct stream copy merging.\n` });
    }
    broadcast({ type: 'exit', code: 0 });
    return;
  }

  // Generate timestamps file
  if (timestamps.length > 0 && opts.output) {
    const ext = path.extname(opts.output);
    const base = path.basename(opts.output, ext);
    const txtPath = path.join(opts.outputDir, `${base}.txt`);
    try {
      fs.writeFileSync(txtPath, timestamps.join('\n'));
      broadcast({ type: 'stdout', text: `\n[Concatenator] Created timestamp file: ${base}.txt\n` });
    } catch (e) {
      broadcast({ type: 'stderr', text: `[Concatenator] Notice: Could not write timestamp file: ${e.message}\n` });
    }
  }

  // Output verification routine
  const verifyOutput = () => {
    try {
      if (!fs.existsSync(outputPath)) {
        broadcast({ type: 'error', text: `\n❌ [Concatenator Check Failed] Output file does not exist: ${outputPath}\n` });
        broadcast({ type: 'exit', code: 1 });
        return;
      }
      const outStat = fs.statSync(outputPath);
      if (outStat.size === 0) {
        broadcast({ type: 'error', text: `\n❌ [Concatenator Check Failed] Output file is empty (0 bytes)!\n` });
        broadcast({ type: 'exit', code: 1 });
        return;
      }

      const outProbe = probeMediaFile(ffprobe, outputPath);
      const outVideo = outProbe?.primaryVideo;
      const outAudio = outProbe?.primaryAudio;
      const outDuration = outProbe?.duration || 0;
      const outSize = outStat.size;

      let isCriticalError = false;

      // Check 1: Video stream presence
      const expectedVideo = fileInfos.some(f => f.primaryVideo);
      if (expectedVideo && !outVideo) {
        isCriticalError = true;
        broadcast({ type: 'error', text: `\n❌ [Concatenator Check Failed] Output file contains NO valid video track! (Only audio or static image was saved).\n` });
      }

      // Check 2: Size ratio check
      if (!opts.forceEncode && totalInputBytes > 0) {
        const sizeRatio = outSize / totalInputBytes;
        if (sizeRatio < 0.5) {
          const pct = (sizeRatio * 100).toFixed(1);
          broadcast({ type: 'stderr', text: `\n⚠ [Concatenator Size Warning] Output size (${formatBytes(outSize)}) is drastically smaller than total input (${formatBytes(totalInputBytes)})!\n` });
          broadcast({ type: 'stderr', text: `  Output is only ${pct}% of the combined input size. A video track or segment may have been dropped.\n` });
        }
      } else if (opts.forceEncode && totalInputBytes > 0) {
        const sizeRatio = outSize / totalInputBytes;
        if (sizeRatio < 0.05) {
          broadcast({ type: 'stderr', text: `\n⚠ [Concatenator Size Notice] Output size (${formatBytes(outSize)}) is unusually small compared to total input (${formatBytes(totalInputBytes)}).\n` });
        }
      }

      // Check 3: Duration check
      if (totalExpectedDuration > 0 && outDuration > 0) {
        if (outDuration < totalExpectedDuration * 0.75 && (totalExpectedDuration - outDuration) > 10) {
          broadcast({ type: 'stderr', text: `\n⚠ [Concatenator Duration Warning] Output duration (${formatDurationSec(outDuration)}) is significantly shorter than expected (~${formatDurationSec(totalExpectedDuration)})!\n` });
        }
      }

      if (!isCriticalError) {
        broadcast({ type: 'stdout', text: `\n✔ [Concatenator Checks Passed] Verification successful!\n` });
        broadcast({ type: 'stdout', text: `  Output:   ${path.basename(outputPath)} (${formatBytes(outSize)})\n` });
        broadcast({ type: 'stdout', text: `  Duration: ${formatDurationSec(outDuration)} (Expected: ~${formatDurationSec(totalExpectedDuration)})\n` });
        if (outVideo) broadcast({ type: 'stdout', text: `  Video:    ${outVideo.codec_name} (${outVideo.width}x${outVideo.height})\n` });
        if (outAudio) broadcast({ type: 'stdout', text: `  Audio:    ${outAudio.codec_name} (${outAudio.channels || 2}ch, ${outAudio.sample_rate || 48000}Hz)\n` });
        broadcast({ type: 'stdout', text: `\n` });
      }

      broadcast({ type: 'exit', code: isCriticalError ? 1 : 0 });
    } catch (vErr) {
      broadcast({ type: 'stdout', text: `\n[Concatenator] Output file created successfully (${vErr.message}).\n` });
      broadcast({ type: 'exit', code: 0 });
    }
  };

  if (opts.forceEncode) {
    const encoder = getBestVideoEncoder(ffmpeg);
    broadcast({ type: 'stdout', text: `\n[Concatenator] Force re-encode enabled. Using encoder: ${encoder}\n` });

    // Use filter_complex to allow merging files with different resolutions/codecs
    const args = ['-y'];
    opts.files.forEach(f => { args.push('-i', f); });

    let filter = '';
    for (let i = 0; i < opts.files.length; i++) {
      filter += `[${i}:V:0][${i}:a:0]`;
    }
    filter += `concat=n=${opts.files.length}:v=1:a=1[v][a]`;

    let cq = '28', crf = '27';
    if (opts.quality === 'high') { cq = '24'; crf = '23'; }
    else if (opts.quality === 'low') { cq = '32'; crf = '31'; }

    let vargs = ['-c:v', encoder, '-preset', 'fast'];
    if (encoder.includes('nvenc')) {
      vargs.push('-rc', 'vbr', '-cq', cq, '-b:v', '0');
    } else if (encoder.includes('amf')) {
      vargs.push('-rc', 'cqp', '-qp_i', cq, '-qp_p', cq, '-qp_b', cq);
    } else if (encoder.includes('qsv')) {
      vargs.push('-global_quality', cq);
    } else {
      vargs.push('-crf', crf);
    }

    args.push('-filter_complex', filter, '-map', '[v]', '-map', '[a]', ...vargs, '-c:a', 'aac', outputPath);
    const child = spawnRunner(ffmpeg, args, { ...opts, suppressExit: true }, broadcast);
    if (child) {
      child.on('close', (code) => {
        if (child._isKilledByUser || opts._isAborted) {
          broadcast({ type: 'exit', code: null });
          return;
        }
        if (code !== 0) {
          broadcast({ type: 'exit', code });
          return;
        }
        verifyOutput();
      });
    }
  } else if (opts.useMkvFix || opts.mkv) {
    // Intermediate MKV workflow for lossless stream copy
    const tempDir = path.join(opts.outputDir, 'concat_temp_' + Date.now());
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

    let mkvFiles = [];
    let ok = true;

    for (let i = 0; i < opts.files.length; i++) {
      if (opts._isAborted) { ok = false; break; }
      if (opts._isPaused) {
        broadcast({ type: 'stdout', text: `\n[Concatenator] Paused. Waiting to resume...\n` });
        await new Promise(resolve => {
          const check = setInterval(() => {
            if (!opts._isPaused || opts._isAborted) {
              clearInterval(check);
              resolve();
            }
          }, 200);
        });
        if (opts._isAborted) { ok = false; break; }
      }

      const file = opts.files[i];
      const mkvFile = path.join(tempDir, `part_${i}.mkv`);
      mkvFiles.push(mkvFile);

      broadcast({ type: 'stdout', text: `\n[Concatenator] Preparing part ${i + 1}/${opts.files.length} (normalizing timestamps to MKV)...\n` });

      const args = ['-y', '-i', file, '-map', '0:V:0?', '-map', '0:a?', '-map', '0:s?', '-dn', '-c', 'copy', mkvFile];
      const child = spawn(ffmpeg, args, { cwd: opts.outputDir, stdio: ['ignore', 'pipe', 'pipe'], env: baseEnv });
      child.opts = opts;
      activeProcs.set(child.pid, child);
      broadcast({ type: 'pid', pid: child.pid });
      if (opts._isPaused) {
        pauseProcess(child.pid);
      }

      child.stdout.on('data', (data) => broadcast({ type: 'stdout', text: data.toString() }));
      child.stderr.on('data', (data) => broadcast({ type: 'stderr', text: data.toString() }));

      await new Promise(resolve => {
        child.on('close', async (code) => {
          activeProcs.delete(child.pid);
          if (child._isKilledByUser || opts._isAborted || code !== 0) ok = false;
          if (opts._isPaused && !child._isKilledByUser && !opts._isAborted) {
            await new Promise(res => {
              const check = setInterval(() => {
                if (!opts._isPaused || child._isKilledByUser || opts._isAborted) {
                  clearInterval(check);
                  res();
                }
              }, 200);
            });
          }
          resolve();
        });
      });

      if (!ok) break;
    }

    if (!ok) {
      broadcast({ type: 'error', text: '\nPreparation of files failed or was stopped.\n' });
      broadcast({ type: 'exit', code: 1 });
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { }
      return;
    }

    broadcast({ type: 'stdout', text: `\n[Concatenator] Merging MKV files...\n` });
    const listFile = path.join(tempDir, 'concat_list.txt');
    const fileLines = mkvFiles.map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(listFile, fileLines);

    const args = ['-y', '-fflags', '+genpts', '-f', 'concat', '-safe', '0', '-i', listFile, '-map', '0:v?', '-map', '0:a?', '-map', '0:s?', '-c', 'copy', outputPath];
    const child = spawnRunner(ffmpeg, args, { ...opts, suppressExit: true }, broadcast);
    if (child) {
      child.on('close', (code) => {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { }
        if (child._isKilledByUser || opts._isAborted) {
          broadcast({ type: 'exit', code: null });
          return;
        }
        if (code !== 0) {
          broadcast({ type: 'exit', code });
          return;
        }
        verifyOutput();
      });
    }
  } else {
    // Direct lossless stream copy using advanced timestamp correction flags
    const listFile = path.join(opts.outputDir, 'concat_list_' + Date.now() + '.txt');
    const fileLines = opts.files.map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(listFile, fileLines);

    broadcast({ type: 'stdout', text: `\n[Concatenator] Merging files directly with stream copy (ignoring DTS gaps)...\n` });

    const args = [
      '-y',
      '-fflags', '+genpts+igndts',
      '-f', 'concat',
      '-safe', '0',
      '-i', listFile,
      '-map', '0:V:0?',
      '-map', '0:a?',
      '-map', '0:s?',
      '-dn',
      '-c', 'copy',
      outputPath
    ];
    const child = spawnRunner(ffmpeg, args, { ...opts, suppressExit: true }, broadcast);
    if (child) {
      child.on('close', (code) => {
        try { fs.unlinkSync(listFile); } catch (e) { }
        if (child._isKilledByUser || opts._isAborted) {
          broadcast({ type: 'exit', code: null });
          return;
        }
        if (code !== 0) {
          broadcast({ type: 'exit', code });
          return;
        }
        verifyOutput();
      });
    }
  }
}

// 7b. Video Merger (rejoins split parts, removing repeated overlap): engine in lib/video-merger.js
async function runMerger(opts, broadcast) {
  if (opts.installFfmpeg) await ensureFfmpeg(opts.ffmpegVersion, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  const ffmpeg = getFfmpegPath();
  let ffprobe = getFfprobePath();
  if (!fs.existsSync(ffprobe)) {
    const fallbackProbe = path.join(path.dirname(ffmpeg), os.platform() === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (fs.existsSync(fallbackProbe)) ffprobe = fallbackProbe;
  }
  opts._isPaused = false;
  opts._isAborted = false;
  const fail = (text) => { broadcast({ type: 'error', text: text + '\n' }); broadcast({ type: 'exit', code: 1 }); };

  if (!opts.files || opts.files.length < 2) return fail('⚠ Please select at least 2 video parts to merge.');
  if (!opts.output) return fail('⚠ Please enter an output filename.');
  const missing = opts.files.filter(f => !fs.existsSync(f));
  if (missing.length) return fail(`❌ File not found: ${missing.join(', ')}`);
  opts.outputDir = opts.outputDir || path.dirname(opts.files[0]);
  const outputPath = path.isAbsolute(opts.output) ? opts.output : path.join(opts.outputDir, opts.output);
  if (opts.files.some(f => path.resolve(f) === path.resolve(outputPath))) return fail('⚠ The output file cannot be one of the input parts.');

  const ctx = {
    ffmpeg, ffprobe,
    log: (text) => broadcast({ type: 'stdout', text }),
    aborted: () => !!opts._isAborted,
    probe: (f) => probeMediaFile(ffprobe, f),
    encoderArgs: () => {
      const enc = getBestVideoEncoder(ffmpeg);
      let cq = '24', crf = '21';                 // high quality: a joined video should look like its parts
      if (opts.quality === 'medium') { cq = '28'; crf = '27'; } else if (opts.quality === 'low') { cq = '32'; crf = '31'; }
      const v = ['-c:v', enc, '-preset', 'fast'];
      if (enc.includes('nvenc')) v.push('-rc', 'vbr', '-cq', cq, '-b:v', '0');
      else if (enc.includes('amf')) v.push('-rc', 'cqp', '-qp_i', cq, '-qp_p', cq, '-qp_b', cq);
      else if (enc.includes('qsv')) v.push('-global_quality', cq);
      else v.push('-crf', crf);
      broadcast({ type: 'stdout', text: `[Merger] Encoder: ${enc}\n` });
      return v;
    },
    run: (exe, args, o = {}) => new Promise((resolve) => {
      if (opts._isAborted) return resolve({ code: -1, out: null, err: '' });
      if (o.stream) broadcast({ type: 'stdout', text: `Spawning: ${exe} ${args.join(' ')}\n\n` });
      // ffmpeg/ffprobe run by absolute path and need nothing from baseEnv's PATH rewrite
      const child = spawn(exe, args, { cwd: opts.outputDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      child.opts = opts;
      activeProcs.set(child.pid, child);
      broadcast({ type: 'pid', pid: child.pid });
      if (opts._isPaused) pauseProcess(child.pid);
      const chunks = [];
      let err = '';
      child.stdout.on('data', (d) => { if (o.capture) chunks.push(d); });
      child.stderr.on('data', (d) => { if (o.stream) broadcast({ type: 'stderr', text: d.toString() }); else err = (err + d.toString()).slice(-4000); });
      child.on('error', (e) => { err += e.message; });
      child.on('close', (code) => { activeProcs.delete(child.pid); resolve({ code, out: Buffer.concat(chunks), err }); });
    })
  };

  broadcast({ type: 'stdout', text: `\n[Merger] ── Merging ${opts.files.length} parts ──\n` });
  try {
    const res = await require('./video-merger').mergeParts(ctx, { ...opts, outputPath });
    if (res.aborted) return broadcast({ type: 'exit', code: null });
    if (res.error) return fail(`❌ [Merger] ${res.error}`);
    const out = probeMediaFile(ffprobe, outputPath);
    const diff = Math.abs((out.duration || 0) - res.expected);
    if (!out.primaryVideo || diff > 1.5) {
      broadcast({ type: 'stderr', text: `\n⚠ [Merger] Output duration ${formatDurationSec(out.duration)} differs from the expected ${formatDurationSec(res.expected)}. Please check the result.\n` });
    } else {
      broadcast({ type: 'stdout', text: `\n✔ [Merger Checks Passed] ${path.basename(outputPath)} (${formatBytes(out.size)}), ${formatDurationSec(out.duration)}${res.cuts ? `, ${res.cuts} overlap${res.cuts > 1 ? 's' : ''} removed` : ''}${res.encoded ? ' (re-encoded)' : ' (video untouched)'}\n` });
    }
    broadcast({ type: 'exit', code: 0 });
  } catch (err) {
    if (opts._isAborted) return broadcast({ type: 'exit', code: null });
    fail(`❌ [Merger] ${err.message}`);
  }
}

// 8. Encoder
async function runEncoder(opts, broadcast) {
  if (opts.installFfmpeg) await ensureFfmpeg(opts.ffmpegVersion, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  const ffmpeg = getFfmpegPath();

  opts._isPaused = false;
  opts._isAborted = false;
  opts.outputDir = opts.outputDir || path.dirname(opts.files[0]);

  for (const file of opts.files) {
    if (opts._isAborted) {
      broadcast({ type: 'exit', code: null });
      return;
    }
    if (opts._isPaused) {
      broadcast({ type: 'stdout', text: `\n[Encoder] Paused. Waiting to resume...\n` });
      await new Promise(resolve => {
        const check = setInterval(() => {
          if (!opts._isPaused || opts._isAborted) {
            clearInterval(check);
            resolve();
          }
        }, 200);
      });
      if (opts._isAborted) {
        broadcast({ type: 'exit', code: null });
        return;
      }
    }

    const ext = path.extname(file);
    const base = path.basename(file, ext);
    const output = path.join(opts.outputDir, `${base}_encoded.mp4`);

    broadcast({ type: 'stdout', text: `Encoding ${base}${ext} -> ${base}_encoded.mp4...\n` });
    // -progress gives machine-readable stats on stdout; warnings/errors stay on stderr
    const args = ['-y', '-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:1', '-i', file];
    let totalSec = 0;
    try { totalSec = probeMediaFile(getFfprobePath(), file).duration || 0; } catch (e) { }

    let resolvedVcodec = opts.vcodec;
    if (resolvedVcodec === 'auto') {
      resolvedVcodec = getBestVideoEncoder(ffmpeg);
      broadcast({ type: 'stdout', text: `Auto-resolved video codec to: ${resolvedVcodec}\n` });
    }

    if (resolvedVcodec && resolvedVcodec !== 'none') {
      args.push('-c:v', resolvedVcodec);
      if (resolvedVcodec !== 'copy') {
        let cq = '28', crf = '27';
        if (opts.quality === 'high') { cq = '24'; crf = '23'; }
        else if (opts.quality === 'low') { cq = '32'; crf = '31'; }

        args.push('-preset', 'fast');
        if (resolvedVcodec.includes('nvenc')) {
          args.push('-rc', 'vbr', '-cq', cq, '-b:v', '0');
        } else if (resolvedVcodec.includes('amf')) {
          args.push('-rc', 'cqp', '-qp_i', cq, '-qp_p', cq, '-qp_b', cq);
        } else if (resolvedVcodec.includes('qsv')) {
          args.push('-global_quality', cq);
        } else {
          args.push('-crf', crf);
        }
      }
    }

    if (opts.acodec) args.push('-c:a', opts.acodec);
    args.push(output);

    const child = spawn(ffmpeg, args, { cwd: opts.outputDir, stdio: ['ignore', 'pipe', 'pipe'], env: baseEnv });
    child.opts = opts;
    activeProcs.set(child.pid, child);
    broadcast({ type: 'pid', pid: child.pid });
    if (opts._isPaused) {
      pauseProcess(child.pid);
    }

    // Both pipes must be read or ffmpeg stalls once they fill (that froze long encodes after a few minutes).
    const startedAt = Date.now();
    const shortName = path.basename(file);
    let prog = {}, lastShown = 0;
    broadcast({ type: 'stdout', text: `[Encoder] ${shortName}: ${resolvedVcodec || 'default'}${totalSec ? ', ' + fmtIaClock(totalSec) + ' long' : ''}. Progress appears below once ffmpeg starts.\n` });
    const showProgress = (final) => {
      const t = Math.max(0, (parseFloat(prog.out_time_us) || parseFloat(prog.out_time_ms) || 0) / 1e6);
      const elapsed = (Date.now() - startedAt) / 1000;
      const speed = t > 0 && elapsed > 0 ? t / elapsed : 0;   // seconds of video per second of work
      const frac = totalSec ? Math.min(1, t / totalSec) : 0;
      const eta = speed > 0 && totalSec ? Math.max(0, (totalSec - t) / speed) : 0;
      const filled = Math.round(frac * 10);
      broadcast({ type: 'stdout', text: `encoding ${shortName}: ${final ? 100 : Math.floor(frac * 100)}%|${'█'.repeat(final ? 10 : filled)}${' '.repeat(final ? 0 : 10 - filled)}| ${fmtIaClock(t)}/${totalSec ? fmtIaClock(totalSec) : '?'} [${fmtIaClock(elapsed)}<${totalSec ? fmtIaClock(eta) : '?'}, ${speed ? speed.toFixed(2) + 'x' : '...'}, ${fmtIaSize(parseInt(prog.total_size, 10) || 0)}B]\n` });
    };
    let outBuf = '';
    child.stdout.on('data', (d) => {
      outBuf += d.toString();
      let i;
      while ((i = outBuf.indexOf('\n')) >= 0) {
        const line = outBuf.slice(0, i).trim(); outBuf = outBuf.slice(i + 1);
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        prog[line.slice(0, eq)] = line.slice(eq + 1);
        if (line.startsWith('progress=')) {
          const now = Date.now();
          if (line === 'progress=end') showProgress(true);
          else if (now - lastShown >= 1000) { lastShown = now; showProgress(false); }
        }
      }
    });
    child.stderr.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));

    let ok = true;
    await new Promise(resolve => {
      child.on('close', async (code) => {
        activeProcs.delete(child.pid);
        if (child._isKilledByUser || opts._isAborted) { ok = false; resolve(); return; }
        if (opts._isPaused) {
          await new Promise(res => {
            const check = setInterval(() => {
              if (!opts._isPaused || child._isKilledByUser || opts._isAborted) {
                clearInterval(check);
                res();
              }
            }, 200);
          });
        }
        if (code !== 0) ok = false;
        resolve();
      });
    });

    if (child._isKilledByUser || opts._isAborted) {
      broadcast({ type: 'exit', code: null });
      return;
    }

    if (!ok) {
      broadcast({ type: 'error', text: 'Encoding failed for ' + base + '\n' });
      broadcast({ type: 'exit', code: 1 });
      return;
    }
  }

  broadcast({ type: 'stdout', text: '\nEncoding complete.\n' });
  broadcast({ type: 'exit', code: 0 });
}

// 9. Internet Archive Upload
// Files this big go up in resumable parts (lib/ia-multipart.js) instead of one `ia upload` PUT, which starts
// over from byte 0 whenever the connection drops.
const IA_RESUMABLE_MIN_BYTES = 1024 * 1024 * 1024;

const fmtIaSize = (b) => {
  const u = ['B', 'K', 'M', 'G', 'T'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return (i === 0 ? b.toFixed(0) : b.toFixed(2)) + u[i];
};
const fmtIaClock = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60;
  return (h ? String(h).padStart(2, '0') + ':' : '') + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0');
};
// Same shape as the tqdm line `ia` prints, so the log pins and updates it in place.
function iaProgressLine(name, sent, total, startedAt, partNumber, parts) {
  const frac = total ? Math.min(1, sent / total) : 1;
  const filled = Math.round(frac * 10);
  const elapsed = (Date.now() - startedAt) / 1000;
  const rate = elapsed > 0 ? sent / elapsed : 0;
  const eta = rate > 0 ? (total - sent) / rate : 0;
  return `uploading ${name}: ${Math.floor(frac * 100)}%|${'█'.repeat(filled)}${' '.repeat(10 - filled)}| ${fmtIaSize(sent)}/${fmtIaSize(total)} [${fmtIaClock(elapsed)}<${fmtIaClock(eta)}, ${fmtIaSize(rate)}B/s]${partNumber && parts ? ` part ${Math.min(partNumber, parts)}/${parts}` : ''}`;
}

// Uploads the big plain files in `files` (absolute paths) resumably. Returns
//   { stopped, failed, fallback }  - fallback: files archive.org's multipart API would not take; give them to `ia`
async function uploadLargeFilesResumable(opts, files, broadcast) {
  const mp = require('./ia-multipart');
  const keys = opts.iaKeys || mp.readIaKeys();   // iaKeys, iaEndpoint, iaPartSize, iaStateDir: test hooks
  if (!keys) {
    broadcast({ type: 'stdout', text: '[Resumable] No archive.org keys found, using the regular uploader.\n' });
    return { stopped: false, failed: false, fallback: files };
  }
  const meta = {
    title: opts.title, description: opts.description, collection: opts.collection, creator: opts.creator,
    date: opts.date, language: opts.language, licenseurl: opts.license,
    subject: opts.subject ? opts.subject.split(',').map(x => x.trim()).filter(Boolean) : undefined
  };
  let mediatype = opts.mediatype;
  if (!mediatype && opts.collection === 'opensource_movies') mediatype = 'movies';
  else if (!mediatype && opts.collection === 'opensource_audio') mediatype = 'audio';
  meta.mediatype = mediatype;
  const stateDir = opts.iaStateDir || path.join(require('./settings-store').getConfigDir(), 'ia-uploads');
  const fallback = [];

  for (const file of files) {
    const name = path.basename(file);
    const ctl = mp.createControl();
    const mockPid = -(Math.floor(Math.random() * 100000) + 1000);
    const mockProc = {
      _isKilledByUser: false, opts,
      kill: () => { mockProc._isKilledByUser = true; ctl.abort(); },
      pause: () => ctl.pause(),
      resume: () => ctl.resume()
    };
    activeProcs.set(mockPid, mockProc);
    broadcast({ type: 'pid', pid: mockPid });
    broadcast({ type: 'stdout', text: `\n[Resumable] ${name} (${fmtIaSize(fs.statSync(file).size)}) - uploading in parts; a dropped connection only repeats the current part.\n` });
    const startedAt = Date.now();
    let lastShown = 0;
    let outageNoted = false, noticeSent = 0, lastSent = 0, lastThrottleNote = 0;
    try {
      const res = await mp.uploadFile({
        file, identifier: opts.identifier, key: name, accessKey: keys.access, secretKey: keys.secret,
        meta, noDerive: !!opts.noDerive, stateDir, ctl, endpoint: opts.iaEndpoint, partSize: opts.iaPartSize, backoffScale: opts.iaBackoffScale,
        log: (t) => {
          broadcast({ type: 'stdout', text: t + '\n' });
          // Tell the user once per outage that this is archive.org's problem, not theirs or the app's
          if (/Retrying in/.test(t) && /SlowDown/i.test(t)) {
            // archive.org asking for fewer requests is routine (several uploads at once, a busy moment): not an outage
            if (Date.now() - lastThrottleNote > 10 * 60 * 1000) {
              lastThrottleNote = Date.now();
              broadcast({ type: 'stdout', text: 'ℹ archive.org asked for a lower request rate (SlowDown). This is normal when several uploads run at once or archive.org is busy. nyx-dlp now spaces out the parts automatically; the upload is fine and keeps going.\n' });
            }
          } else if (/Retrying in/.test(t) && /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|\b50[0-4]\b|timed? ?out/i.test(t)) {
            if (!outageNoted) {
              outageNoted = true;
              noticeSent = lastSent;
              broadcast({ type: 'stdout', text: 'ℹ archive.org is not accepting uploads right now (its servers are down or busy). This is not a problem with your connection or the app. The upload keeps retrying on its own and will carry on as soon as archive.org is back. Progress is saved if you stop.\n' });
            }
          } else if (/^\s*Resuming:/.test(t)) outageNoted = false;
        },
        onProgress: ({ sent, total, partNumber, parts }) => {
          lastSent = sent;
          if (outageNoted && sent > noticeSent + 8 * 1024 * 1024) outageNoted = false;   // uploading again: next outage gets a new notice
          const now = Date.now();
          if (now - lastShown < 1000 && sent < total) return;
          lastShown = now;
          broadcast({ type: 'stdout', text: iaProgressLine(name, sent, total, startedAt, partNumber, parts) + '\n' });
        }
      });
      const total = fs.statSync(file).size;
      broadcast({ type: 'stdout', text: iaProgressLine(name, total, total, startedAt) + '\n' });
      broadcast({ type: 'stdout', text: `✔ [Resumable] ${name} uploaded${res.resumed ? ' (resumed)' : ''}.\n` });
    } catch (e) {
      if (mockProc._isKilledByUser || e.code === 'ABORTED') {
        broadcast({ type: 'stdout', text: `\n⏹ [Resumable] Stopped. Progress on ${name} is saved; start the upload again to continue where it left off.\n` });
        return { stopped: true, failed: false, fallback };
      }
      // archive.org refused to start a multipart upload (not the keys, not the network): let `ia` try it the old way
      if (e.status === 501 || e.status === 405 || e.status === 400 || e.code === 'NoUploadId') {
        broadcast({ type: 'stdout', text: `⚠ [Resumable] archive.org would not start a multipart upload for ${name} (${e.message}). Using the regular uploader for it.\n` });
        fallback.push(file);
      } else {
        broadcast({ type: 'error', text: `✖ [Resumable] ${name}: ${e.message}\nProgress is saved; start the upload again to continue where it left off.\n` });
        return { stopped: false, failed: true, fallback };
      }
    } finally {
      activeProcs.delete(mockPid);
    }
  }
  return { stopped: false, failed: false, fallback };
}

async function runIaUpload(opts, broadcast) {
  const baseArgs = ['upload', opts.identifier];

  if (opts.title) baseArgs.push('--metadata', `title:${opts.title}`);
  if (opts.description) baseArgs.push('--metadata', `description:${opts.description}`);
  if (opts.collection) baseArgs.push('--metadata', `collection:${opts.collection}`);
  if (opts.creator) baseArgs.push('--metadata', `creator:${opts.creator}`);
  if (opts.date) baseArgs.push('--metadata', `date:${opts.date}`);
  if (opts.language) baseArgs.push('--metadata', `language:${opts.language}`);
  if (opts.license) baseArgs.push('--metadata', `licenseurl:${opts.license}`);

  if (opts.subject) {
    const tags = opts.subject.split(',').map(s => s.trim()).filter(Boolean);
    for (const tag of tags) baseArgs.push('--metadata', `subject:${tag}`);
  }

  let mediatype = opts.mediatype;
  if (!mediatype && opts.collection) {
    if (opts.collection === 'opensource_movies') mediatype = 'movies';
    else if (opts.collection === 'opensource_audio') mediatype = 'audio';
  }
  if (mediatype) baseArgs.push('--metadata', `mediatype:${mediatype}`);

  if (opts.noDerive) {
    baseArgs.push('--no-derive');
  }

  // Preserve folder structures instead of flattening them
  baseArgs.push('--keep-directories');

  // A stand-in "process" so Stop also works while nothing is running: during the check below and between retries.
  const job = { opts, kill: () => {} };
  const jobId = `ia_job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`; // text, so Stop never signals a real process
  const holdStop = () => { activeProcs.set(jobId, job); broadcast({ type: 'pid', pid: jobId }); };
  const stopped = () => !!job._isKilledByUser;

  let files = opts.files;
  if (opts.skipExisting) {
    holdStop();
    broadcast({ type: 'stdout', text: 'Checking what the item already has (large files take a while to read)...\n' });
    try {
      files = await require('./ia-skip').filesToUpload(opts.identifier, files, (text) => broadcast({ type: 'stdout', text: text + '\n' }), undefined, stopped);
    } finally { activeProcs.delete(jobId); }
    if (stopped()) { broadcast({ type: 'exit', code: null }); return; }
    if (!files.length) {
      broadcast({ type: 'stdout', text: '✔ Nothing to upload: archive.org already has these files.\n' });
      broadcast({ type: 'exit', code: 0 });
      return;
    }
  }

  // archive.org stores each pick under its own name, so two picks with one name would overwrite each other
  const names = new Map();
  for (const f of files) {
    const name = path.basename(f);
    if (names.has(name)) {
      broadcast({ type: 'error', text: `✖ Two picks are both named "${name}" (${names.get(name)} and ${f}). One would overwrite the other on archive.org. Rename one, or upload them separately.\n` });
      broadcast({ type: 'exit', code: 1 });
      return;
    }
    names.set(name, f);
  }

  // Big plain files go up in resumable parts first; everything else (folders, small files) use the regular ia uploader.
  const bigFiles = [];
  const regularFiles = [];
  if (opts.resumable !== false) {
    const minBytes = opts.resumableMinBytes || IA_RESUMABLE_MIN_BYTES;
    for (const f of files) {
      let st = null;
      try { st = fs.statSync(f); } catch (e) { }
      (st && st.isFile() && st.size >= minBytes ? bigFiles : regularFiles).push(f);
    }
  } else {
    regularFiles.push(...files);
  }

  if (bigFiles.length) {
    const r = await uploadLargeFilesResumable(opts, bigFiles, broadcast);
    if (r.stopped) { broadcast({ type: 'exit', code: null }); return; }
    if (r.failed) { broadcast({ type: 'exit', code: 1 }); return; }
    regularFiles.push(...r.fallback);   // archive.org would not take these in parts: the regular uploader does them
  }

  // The resumable uploader talks to archive.org directly; the `ia` CLI is only needed for what is left.
  let iaBin = null;
  if (regularFiles.length) {
    try {
      await ensureIa(opts.autoIa !== 'false' && opts.autoIa !== false, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
    } catch (e) {
      broadcast({ type: 'exit', code: 1 });
      return;
    }
    iaBin = getIaPath();
  }

  // Group files by their parent directory to maintain relative structure
  const groups = {};
  for (const f of regularFiles) {
    const dir = path.dirname(f);
    let base = path.basename(f);
    let isDir = false;
    try { isDir = fs.statSync(f).isDirectory(); } catch (e) { }
    if (isDir) base += '/'; // Append POSIX trailing slash to prevent folder name duplication bug and consecutive slashes (//) in IA CLI
    // `ia` would read "-name" as an option. Such files go as "./-name", without --keep-directories so the "./" stays out of the item.
    const dashed = !isDir && base.startsWith('-');
    const key = `${dashed ? 1 : 0}${dir}`;
    if (!groups[key]) groups[key] = { dir, dashed, names: [] };
    groups[key].names.push(dashed ? `./${base}` : base);
  }

  const MAX_RETRIES = 3;
  let isKilled = false;

  for (const { dir, dashed, names: picks } of Object.values(groups)) {
    if (isKilled) break;
    const args = [...baseArgs.filter(a => !dashed || a !== '--keep-directories'), ...picks];
    let attempt = 0;

    const runAttempt = () => {
      return new Promise((resolve) => {
        broadcast({ type: 'stdout', text: `Spawning in ${dir}:\n${iaBin} ${args.join(' ')}\n\n` });
        const env = { ...baseEnv, COLUMNS: '1000' };
        const child = spawn(iaBin, args, {
          cwd: dir,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: env
        });
        activeProcs.set(child.pid, child);
        broadcast({ type: 'pid', pid: child.pid });

        child.stdout.on('data', (data) => broadcast({ type: 'stdout', text: data.toString() }));
        child.stderr.on('data', (data) => broadcast({ type: 'stderr', text: data.toString() }));

        child.on('close', (code) => {
          activeProcs.delete(child.pid);
          if (child._isKilledByUser) {
            isKilled = true;
            broadcast({ type: 'exit', code: null });
            resolve(true);
          } else {
            resolve(code === 0);
          }
        });

        child.on('error', (err) => {
          broadcast({ type: 'error', text: err.message });
          resolve(false);
        });
      });
    };

    while (attempt < MAX_RETRIES) {
      attempt++;
      if (attempt > 1) {
        broadcast({ type: 'stdout', text: `\n--- Upload Attempt ${attempt} of ${MAX_RETRIES} ---\n` });
      }
      const success = await runAttempt();
      if (isKilled) return;
      if (success) break; // Break retry loop, proceed to next group if any

      if (attempt < MAX_RETRIES) {
        broadcast({ type: 'stdout', text: `\n⚠ Upload attempt ${attempt} failed! Retrying in 5 seconds (Attempt ${attempt + 1} of ${MAX_RETRIES})...\n\n` });
        holdStop();
        for (let i = 0; i < 50 && !stopped(); i++) await new Promise(r => setTimeout(r, 100));
        activeProcs.delete(jobId);
        if (stopped()) { broadcast({ type: 'exit', code: null }); return; }
      } else {
        broadcast({ type: 'stdout', text: `\n✖ Upload failed after ${MAX_RETRIES} attempts.\n` });
        broadcast({ type: 'exit', code: 1 });
        return;
      }
    }
  }

  if (!isKilled) {
    broadcast({ type: 'exit', code: 0 });
  }
}

// 10.5 Internet Archive Edit Metadata
async function runIaEdit(opts, broadcast) {
  try {
    await ensureIa(opts.autoIa !== 'false' && opts.autoIa !== false, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  } catch (e) {
    broadcast({ type: 'exit', code: 1 });
    return;
  }
  const iaBin = getIaPath();

  const metadataArgs = ['metadata', opts.identifier];
  let hasMetadata = false;
  const uploadFiles = [];

  for (const act of opts.actions) {
    if (act.action === 'upload') {
      uploadFiles.push(...act.files);
    } else {
      metadataArgs.push(`--${act.action}`);
      metadataArgs.push(`${act.key}:${act.val}`);
      hasMetadata = true;
    }
  }

  opts.env = { ...baseEnv, COLUMNS: '1000' };

  if (hasMetadata && uploadFiles.length > 0) {
    // Run metadata, then run upload
    broadcast({ type: 'stdout', text: `▶ Running metadata changes...\n` });
    const metaProc = spawn(iaBin, metadataArgs, { env: opts.env });

    metaProc.stdout.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() }));
    metaProc.stderr.on('data', (d) => broadcast({ type: 'stdout', text: d.toString() })); // Send stderr to stdout for visibility

    metaProc.on('close', (code) => {
      if (code !== 0) {
        broadcast({ type: 'stdout', text: `\n❌ Metadata update failed with code ${code}.\n` });
        broadcast({ type: 'exit', code });
        return;
      }
      broadcast({ type: 'stdout', text: `\n▶ Running file upload...\n` });
      const uploadArgs = ['upload', opts.identifier, ...uploadFiles];
      spawnRunner(iaBin, uploadArgs, opts, broadcast);
    });

    // Bind current PID for stopping
    broadcast({ type: 'pid', pid: metaProc.pid });
    activeProcs.set(metaProc.pid, metaProc);
    metaProc.on('exit', () => activeProcs.delete(metaProc.pid));
  } else if (hasMetadata) {
    spawnRunner(iaBin, metadataArgs, opts, broadcast);
  } else if (uploadFiles.length > 0) {
    const uploadArgs = ['upload', opts.identifier, ...uploadFiles];
    spawnRunner(iaBin, uploadArgs, opts, broadcast);
  } else {
    broadcast({ type: 'stdout', text: `\n⚠ No valid actions found.\n` });
    broadcast({ type: 'exit', code: 0 });
  }
}

// 11. Internet Archive Download
async function runIaDownload(opts, broadcast) {
  try {
    await ensureIa(opts.autoIa !== 'false' && opts.autoIa !== false, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  } catch (e) {
    broadcast({ type: 'exit', code: 1 });
    return;
  }
  const iaBin = getIaPath();

  opts.env = { ...baseEnv, COLUMNS: '1000' };
  const files = (Array.isArray(opts.files) ? opts.files : []).filter(f => f && !f.startsWith('-'));

  // Faster path: aria2c with multiple connections per file and several files at once.
  if (opts.useAria2 !== false && opts.useAria2 !== 'false') {
    const sendLog = (msg) => broadcast({ type: 'stdout', text: msg + '\n' });
    const aria2 = await ensureAria2c(opts.autoAria2 !== false && opts.autoAria2 !== 'false', sendLog);
    if (aria2) {
      try {
        if (await runIaDownloadAria2(aria2, iaBin, files, opts, broadcast)) return;
      } catch (e) {
        broadcast({ type: 'stdout', text: `[IA] aria2c download could not start (${e.message}) — using the standard downloader.\n` });
      }
    }
  }

  // Standard path. Names starting with '-' are skipped above so they can't be read as flags.
  const args = ['download', opts.identifier, ...files];
  if (opts.glob) args.push('--glob', opts.glob);
  args.push('--destdir', opts.outputDir);
  spawnRunner(iaBin, args, opts, broadcast);
}

// Reads the user's IA S3 keys (written by `ia configure`) so aria2c can fetch
// restricted items too. Returns null when not logged in (public items need no auth).
function readIaAuthHeader() {
  const home = os.homedir();
  for (const p of [path.join(home, '.config', 'internetarchive', 'ia.ini'), path.join(home, '.ia'), path.join(home, '.config', 'ia.ini')]) {
    try {
      const ini = fs.readFileSync(p, 'utf-8');
      const access = /^\s*access\s*=\s*(\S+)/im.exec(ini);
      const secret = /^\s*secret\s*=\s*(\S+)/im.exec(ini);
      if (access && secret) return `Authorization: LOW ${access[1]}:${secret[1]}`;
    } catch (_) {}
  }
  return null;
}

// aria2c --input-file body: one entry per file, saved to <outputDir>/<identifier>/<file path>
// exactly where `ia download` would put it. The auth header lives in this temp file
// (not on the command line) so the keys never show up in the output log.
function buildAria2Input(identifier, names, outputDir, authHeader) {
  const lines = [];
  for (const name of names) {
    const url = `https://archive.org/download/${encodeURIComponent(identifier)}/${name.split('/').map(encodeURIComponent).join('/')}`;
    lines.push(url, `  dir=${path.join(outputDir, identifier, path.dirname(name))}`, `  out=${path.basename(name)}`);
    if (authHeader) lines.push(`  header=${authHeader}`);
  }
  return lines.join('\n') + '\n';
}

// Rewrites aria2c's raw console output into the same style the rest of the app uses:
//   - progress becomes one in-place "Downloading <file>: NN%|bar| done/total [speed, ETA]" line
//     (the IA progress format terminal.js already pins and updates in place)
//   - per-file results become "✔ Completed <file> — 100%" lines
//   - blank padding, summary banners and the results table are dropped
//   - repeated per-connection HTTP errors collapse into one warning
function createAria2Formatter(broadcast, defaultName) {
  const names = new Map();   // gid -> file name (learned from the periodic "FILE:" summary)
  const warned = new Set();
  let buf = '';
  let lastGid = null;
  const out = (text) => broadcast({ type: 'stdout', text: text + '\n' });
  const bar = (pct) => '█'.repeat(Math.round(pct / 5)).padEnd(20, ' ');

  const handleLine = (raw) => {
    const line = raw.trim();
    if (!line) return;
    if (/^\*{3} Download Progress Summary|^[=\-]{10,}$|^Download Results:|^gid\s+\|stat|^[=+]{10,}$|^Status Legend:|^\(\w+\):/i.test(line)) return;

    const entries = [...line.matchAll(/\[#(\w+) ([\d.]+\w*)\/([\d.]+\w*)(?:\((\d+)%\))?(?: CN:(\d+))?(?: DL:(\S+?))?(?: ETA:(\S+?))?\]/g)];
    if (entries.length > 0) {
      lastGid = entries[0][1];
      const [, gid, done, total, pct, , speed, eta] = entries[0];
      const p = pct ? parseInt(pct, 10) : 0;
      const name = names.get(gid) || defaultName || 'files';
      const more = entries.length > 1 ? ` (+${entries.length - 1} more)` : '';
      const stats = [speed && speed !== '0B' ? `${speed}/s` : null, eta ? `ETA ${eta}` : null].filter(Boolean).join(', ');
      out(`Downloading ${name}${more}: ${p}%|${bar(p)}| ${done}/${total}${stats ? ` [${stats}]` : ''}`);
      return;
    }

    const file = /^FILE:\s*(.+?)(?:\s+\(\d+more\))?$/.exec(line);
    if (file) {
      if (lastGid) names.set(lastGid, path.basename(file[1].replace(/\\/g, '/')));
      return;
    }

    const result = /^(\w+)\s*\|\s*(\w+)\s*\|\s*([^|]*?)\s*\|\s*(.+)$/.exec(line);
    if (result) {
      const [, , stat, speed, target] = result;
      const name = path.basename(target.replace(/\\/g, '/'));
      out(stat === 'OK' ? `✔ Completed ${name} — 100% (avg ${speed})` : `✖ Failed ${name} (${stat})`);
      return;
    }

    // Per-connection errors (e.g. one of 16 connections got HTTP 500) are retried by aria2c itself.
    if (/\[(ERROR|WARN)\]|^Exception:|^\s*->\s*\[/.test(line)) {
      const status = /status=(\d+)/.exec(line);
      if (status) {
        if (!warned.has(status[1])) { warned.add(status[1]); out(`⚠ Server returned HTTP ${status[1]} on a connection — aria2c is retrying automatically.`); }
      } else if (/^Exception:|^->|CUID#\d+ - Download aborted/.test(line)) {
        // detail line of an error we already summarised
      } else {
        out(`⚠ ${line.replace(/^\d+\/\d+ [\d:]+ \[\w+\]\s*/, '')}`);
      }
      return;
    }
    out(line);
  };

  return (msg) => {
    if (msg.type === 'stdout' || msg.type === 'stderr') {
      buf += msg.text;
      const parts = buf.split(/[\r\n]+/);
      buf = parts.pop();
      parts.forEach(handleLine);
    } else {
      if (msg.type === 'exit' && buf) { handleLine(buf); buf = ''; }
      broadcast(msg);
    }
  };
}

function execFileText(exe, args) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout));
  });
}

// Returns true once aria2c has been spawned (its exit is reported by spawnRunner).
async function runIaDownloadAria2(aria2, iaBin, files, opts, broadcast) {
  let names = files;
  if (names.length === 0) {
    broadcast({ type: 'stdout', text: `[IA] Reading file list for ${opts.identifier}...\n` });
    const listArgs = ['list', opts.identifier];
    if (opts.glob) listArgs.push('--glob', opts.glob);
    names = (await execFileText(iaBin, listArgs)).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (names.length === 0) throw new Error('no files found for that item/folder');
  }
  if (opts._isAborted) { broadcast({ type: 'exit', code: null }); return true; }

  const inputFile = path.join(os.tmpdir(), `nyx-aria2-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`);
  fs.writeFileSync(inputFile, buildAria2Input(opts.identifier, names, opts.outputDir, readIaAuthHeader()), { encoding: 'utf-8', mode: 0o600 });

  const args = [
    '-i', inputFile,
    '-x', '16', '-s', '16', '-k', '1M',   // up to 16 connections per file
    '-j', '4',                            // 4 files at once
    '-c', '--auto-file-renaming=false', '--file-allocation=none',
    '--max-tries=5', '--retry-wait=5',
    // Items contain .torrent/.meta4 files: download them as plain files, don't follow/seed them.
    '--follow-torrent=false', '--follow-metalink=false', '--seed-time=0',
    '--summary-interval=5', '--console-log-level=warn', '--human-readable=true'
  ];
  broadcast({ type: 'stdout', text: `[IA] Downloading ${names.length} file(s) with aria2c (16 connections/file, 4 files at once)...\n` });
  const child = spawnRunner(aria2, args, { ...opts, env: opts.env }, createAria2Formatter(broadcast, names.length === 1 ? path.basename(names[0]) : opts.identifier));
  if (!child) { try { fs.unlinkSync(inputFile); } catch (_) {} return true; }
  child.on('close', () => { try { fs.unlinkSync(inputFile); } catch (_) {} });
  return true;
}

// 11. Internet Archive Auth Helpers
function checkIaAuth(autoIa) {
  return new Promise((resolve) => {
    ensureIa(autoIa !== 'false' && autoIa !== false, () => { }).then(() => {
      const iaBin = getIaPath();
      execFile(iaBin, ['configure', '--check'], (error, stdout, stderr) => {
        if (!error) return resolve(true);
        // `--check` phones archive.org; a network failure is not "logged out" when the keys are saved locally
        const netFail = /ConnectionError|Max retries|SSLError|timed? ?out|getaddrinfo|ECONN|Name or service|ProxyError/i.test(`${stderr}\n${stdout}`);
        let keys = null;
        try { keys = netFail ? require('./ia-multipart').readIaKeys() : null; } catch (e) { }
        resolve(!!keys);
      });
    }).catch(() => resolve(false));
  });
}

function runIaConfigure(email, password, autoIa) {
  return new Promise((resolve) => {
    ensureIa(autoIa !== 'false' && autoIa !== false, () => { }).then(() => {
      const iaBin = getIaPath();
      execFile(iaBin, ['configure', '--username', email, '--password', password], (error, stdout, stderr) => {
        if (error) {
          // ia prints a full Python traceback on network errors: keep only the last few lines for the UI
          const raw = String(stderr || stdout || error.message).trim();
          const lines = raw.split(/\r?\n/).filter(l => l.trim());
          const net = /ConnectionError|Max retries|SSLError|timed? ?out|getaddrinfo|ECONN|ProxyError/i.test(raw);
          const tail = lines.slice(-3).join('\n');
          resolve({ success: false, error: (net ? 'Could not reach archive.org (check your connection, VPN or proxy and try again).\n' : '') + tail });
        } else {
          resolve({ success: true });
        }
      });
    }).catch((e) => {
      resolve({ success: false, error: e.message });
    });
  });
}

function unlinkIa() {
  const os = require('os');
  const possiblePaths = [
    path.join(os.homedir(), '.config', 'internetarchive', 'ia.ini'),
    path.join(os.homedir(), '.ia'),
    path.join(os.homedir(), '.config', 'ia.ini')
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch (e) { }
    }
  }
}

function stopProc(pid) {
  if (pid !== undefined && pid !== null && pid !== '') {
    const numPid = typeof pid === 'string' ? parseInt(pid, 10) : pid;
    const p = activeProcs.get(pid) || (numPid ? activeProcs.get(numPid) : null) || (typeof pid === 'number' ? activeProcs.get(String(pid)) : null);
    if (p) {
      p._isKilledByUser = true;
      if (p.opts) {
        p.opts._isAborted = true;
        p.opts._isPaused = false;
      }
    }
    // Resume process first in case it was suspended so Windows process threads can accept termination
    if (numPid && numPid > 0) resumeProcess(numPid);
    // Kill the descendant tree first while the parent process handle and PID are still valid
    killProcess(pid);
    if (numPid && numPid !== pid) killProcess(numPid);
    if (p && typeof p.kill === 'function') {
      try { p.kill('SIGKILL'); } catch (e) { }
    }
    activeProcs.delete(pid);
    if (numPid) activeProcs.delete(numPid);
    if (typeof pid === 'number') activeProcs.delete(String(pid));
  } else {
    for (const [procPid, proc] of activeProcs.entries()) {
      proc._isKilledByUser = true;
      if (proc.opts) {
        proc.opts._isAborted = true;
        proc.opts._isPaused = false;
      }
      const n = typeof procPid === 'number' ? procPid : parseInt(procPid, 10);
      if (n > 0) resumeProcess(n);
      killProcess(procPid);
      if (typeof proc.kill === 'function') {
        try { proc.kill('SIGKILL'); } catch (e) { }
      }
    }
    activeProcs.clear();
  }
}

function pauseProc(pid) {
  if (pid !== undefined && pid !== null && pid !== '') {
    const numPid = typeof pid === 'string' ? parseInt(pid, 10) : pid;
    const p = activeProcs.get(pid) || (numPid ? activeProcs.get(numPid) : null) || (typeof pid === 'number' ? activeProcs.get(String(pid)) : null);
    if (p) {
      p._isPaused = true;
      if (p.opts) p.opts._isPaused = true;
      if (typeof p.pause === 'function') {
        try { p.pause(); } catch (e) { }
      }
    }
    if (numPid && numPid > 0) {
      pauseProcess(numPid);
    } else if (typeof pid === 'number' && pid > 0) {
      pauseProcess(pid);
    }
  } else {
    for (const [procPid, proc] of activeProcs.entries()) {
      proc._isPaused = true;
      if (proc.opts) proc.opts._isPaused = true;
      if (typeof proc.pause === 'function') {
        try { proc.pause(); } catch (e) { }
      }
      const n = typeof procPid === 'number' ? procPid : parseInt(procPid, 10);
      if (n > 0) pauseProcess(n);
    }
  }
}

function resumeProc(pid) {
  if (pid !== undefined && pid !== null && pid !== '') {
    const numPid = typeof pid === 'string' ? parseInt(pid, 10) : pid;
    const p = activeProcs.get(pid) || (numPid ? activeProcs.get(numPid) : null) || (typeof pid === 'number' ? activeProcs.get(String(pid)) : null);
    if (p) {
      p._isPaused = false;
      if (p.opts) p.opts._isPaused = false;
      if (typeof p.resume === 'function') {
        try { p.resume(); } catch (e) { }
      }
    }
    if (numPid && numPid > 0) {
      resumeProcess(numPid);
    } else if (typeof pid === 'number' && pid > 0) {
      resumeProcess(pid);
    }
  } else {
    for (const [procPid, proc] of activeProcs.entries()) {
      proc._isPaused = false;
      if (proc.opts) proc.opts._isPaused = false;
      if (typeof proc.resume === 'function') {
        try { proc.resume(); } catch (e) { }
      }
      const n = typeof procPid === 'number' ? procPid : parseInt(procPid, 10);
      if (n > 0) resumeProcess(n);
    }
  }
}

// Number of live child processes / batch handles / rest timers (used by the exit confirmation).
function getActiveTaskCount() {
  return activeProcs.size;
}

function stopAll() {
  stopProc();
}

// Refuse to start a run while one of the tools it needs is being updated.
const toolLock = require('./tool-lock');
const RUN_TOOLS = {
  runLivestream: ['ytdlp', 'ffmpeg', 'streamlink'],
  runYtdlp: ['ytdlp', 'ffmpeg'],
  runBatch: ['ytdlp', 'ffmpeg'],
  runM3u8: ['ffmpeg', 'streamlink'],
  runGalleryDl: ['gallerydl'],
  runSplitter: ['ffmpeg'],
  runDuplicates: ['ffmpeg'],
  runConcatenator: ['ffmpeg'],
  runMerger: ['ffmpeg'],
  runEncoder: ['ffmpeg'],
  runIaUpload: ['ia'],
  runIaEdit: ['ia'],
  runIaDownload: ['ia', 'aria2c']
};
// The bundled bgutil PO-token server starts in the background at launch (first run also
// installs its dependencies). A YouTube run begun before it is ready would silently lose
// full-quality formats, so hold the run until it is up (or failed).
const BGUTIL_RUNNERS = new Set(['runYtdlp', 'runBatch', 'runLivestream']);
const BGUTIL_MAX_WAIT_MS = 5 * 60 * 1000;
const BGUTIL_GRACE_MS = 30 * 1000; // "running" but not answering yet
// PO tokens only matter to YouTube, so a Twitch / m3u8 / other-site run must not wait for the server.
function runUsesYoutube(opts) {
  const urls = [opts.url, ...(Array.isArray(opts.urls) ? opts.urls : [])].map(u => (u && typeof u === 'object' ? u.url : u));
  return urls.some(isYoutubeUrl);
}
async function waitForBgutil(opts, broadcast) {
  if (!opts || !opts.bgutilUrl || !runUsesYoutube(opts)) return;
  const bgutil = require('./ensure-bgutil-server');
  const log = (text) => broadcast({ type: 'stdout', text: text + '\n' });
  // Trust a real /ping, not just the reported state: the state can say "running" while the
  // server is not answering yet (or any more), which silently costs the run its PO tokens.
  if (await bgutil.pingUrl(opts.bgutilUrl)) return;
  const state = () => bgutil.getStatus().state;
  const startingUp = () => ['installing', 'starting'].includes(state());
  const t0 = Date.now();
  const limit = startingUp() ? BGUTIL_MAX_WAIT_MS : BGUTIL_GRACE_MS;
  if (startingUp()) log('[bgutil] PO-token server is still starting up, waiting for it before downloading...');
  else if (state() === 'running') log('[bgutil] PO-token server is not answering on /ping yet, waiting for it before downloading...');
  else {
    const st = bgutil.getStatus();
    log(`[bgutil] ⚠ PO-token server is not available (${st.state}${st.detail ? ': ' + st.detail : ''}). Continuing without it; some YouTube formats may be missing.`);
    return;
  }
  let lastLog = 0, ok = false;
  while (Date.now() - t0 < limit) {
    await new Promise(r => setTimeout(r, 500));
    if (await bgutil.pingUrl(opts.bgutilUrl)) { ok = true; break; }
    if (!startingUp() && state() !== 'running') break;
    if (Date.now() - lastLog > 5000) {
      lastLog = Date.now();
      log(`[bgutil] still ${state()}... (${Math.round((Date.now() - t0) / 1000)}s)`);
    }
  }
  if (ok) log(`[bgutil] ✔ PO-token server is up (waited ${((Date.now() - t0) / 1000).toFixed(1)}s), continuing.`);
  else {
    const st = bgutil.getStatus();
    log(`[bgutil] ⚠ PO-token server is not available (${st.state}${st.detail ? ': ' + st.detail : ''}). Continuing without it; some YouTube formats may be missing.`);
  }
}

function gateRunner(name, fn) {
  return async function (opts, broadcast) {
    const busy = toolLock.firstUpdating(RUN_TOOLS[name]);
    if (!busy) {
      if (BGUTIL_RUNNERS.has(name)) await waitForBgutil(opts, broadcast);
      return fn.apply(this, arguments);
    }
    broadcast({ type: 'error', text: `${busy} is being updated right now. Please try again in a moment.` });
    broadcast({ type: 'exit', code: 1 });
  };
}

// Settings > Duplicate files: check what a download added before its "exit" reaches the UI.
// IA downloads are left out on purpose: an item's original and derivative copies would count as duplicates.
// yt-dlp and gallery-dl read anything starting with "-" as an option (--exec runs programs).
const isOptionLike = (u) => /^\s*-/.test(String(sanitizeStreamUrl((u && typeof u === 'object' ? u.url : u)) || ''));

function withLinkCheck(fn) {
  return (opts, broadcast) => {
    if ([opts.url, ...(Array.isArray(opts.urls) ? opts.urls : [])].some(isOptionLike)) {
      broadcast({ type: 'stderr', text: 'A link cannot start with "-".\n' });
      broadcast({ type: 'exit', code: 1 });
      return;
    }
    return fn(opts, broadcast);
  };
}

// Options can arrive from the web page or Discord. Bad ones must fail that job, not the whole app.
function guard(fn) {
  return async (opts, broadcast) => {
    try {
      if (!opts || typeof opts !== 'object') throw new Error('No options were given.');
      return await fn(opts, broadcast);
    } catch (err) {
      broadcast({ type: 'stderr', text: `Could not run this job: ${err.message}\n` });
      broadcast({ type: 'exit', code: 1 });
    }
  };
}

function withDedupe(fn) {
  return function (opts, broadcast) {
    const mode = require('./settings-store').getSettingValue('download-duplicates', 'off');
    if ((mode !== 'move' && mode !== 'delete') || !opts || !opts.outputDir) return fn.apply(this, arguments);
    const { listMedia, dedupeNewFiles } = require('./dedupe');
    const dir = opts.outputDir;
    const before = new Set(listMedia(dir));
    const keep = require('./settings-store').getSettingValue('duplicates-keep-first', false);
    const keepFirst = keep === true || keep === 'true';
    const cacheDir = path.join(path.dirname(require('./settings-store').settingsFilePath), 'duplicate-cache');
    return fn.call(this, opts, async (data) => {
      if (data && data.type === 'exit' && data.code !== null) {
        const log = (text) => broadcast({ type: 'stdout', text: text + '\n' });
        try { await dedupeNewFiles({ dir, before, mode, keepFirst, cacheDir, ffmpeg: getFfmpegPath(), ffprobe: getFfprobePath(), log }); } catch (e) { log(`[Duplicates] Check failed: ${e.message}`); }
      }
      broadcast(data);
    });
  };
}

// Folder -> the matches of its last "list" scan. The review screen may only remove files that are in here.
const reviewable = new Map();
function removeReviewed(dir, remove, mode, log, stopped) {
  const { removeCopy } = require('./dedupe');
  const chosen = new Set(remove);
  const unchanged = (item) => { try { const st = fs.statSync(item.path); return st.size === item.size && st.mtimeMs === item.mtimeMs; } catch (_) { return false; } };
  let done = 0;
  for (const group of reviewable.get(dir) || []) {
    const picked = group.filter((item) => chosen.has(item.path));
    if (!picked.length) continue;
    if (!group.some((item) => !chosen.has(item.path) && unchanged(item))) { log(`⚠ [Duplicates] Kept ${path.relative(dir, picked[0].path)}: no other copy would be left.`); continue; }
    for (const item of picked) {
      if (stopped()) return;
      const name = path.relative(dir, item.path);
      if (!unchanged(item)) { log(`⚠ [Duplicates] Skipped ${name}: it changed since the scan.`); continue; }
      try { removeCopy(item.path, mode); done++; log(`✔ [Duplicates] ${mode === 'delete' ? 'Deleted' : 'Moved'} ${name}.`); } catch (e) { log(`⚠ [Duplicates] Could not ${mode} ${name}: ${e.message}`); }
    }
  }
  log(`✔ [Duplicates] ${done} file(s) ${mode === 'delete' ? 'deleted' : 'moved'}.`);
}

// Duplicate Finder: the same check as after a download, over a whole folder the user picks.
async function runDuplicates(opts, broadcast) {
  const fail = (text) => { broadcast({ type: 'stderr', text: text + '\n' }); broadcast({ type: 'exit', code: 1 }); };
  const dir = String(opts.folder || '').trim();
  let isDir = false;
  try { isDir = !!dir && fs.statSync(dir).isDirectory(); } catch (_) {}
  if (!isDir) return fail(`Folder not found: "${dir}"`);
  if (opts.installFfmpeg) await ensureFfmpeg(opts.ffmpegVersion, (msg) => broadcast({ type: 'stdout', text: msg + '\n' }));
  const mode = opts.action === 'move' || opts.action === 'delete' ? opts.action : 'list'; // anything else changes nothing

  const id = `dup_${Date.now()}`; // a text id, so Stop never signals a real process
  const job = { opts, kill: () => {} };
  activeProcs.set(id, job);
  broadcast({ type: 'pid', pid: id });
  const { dedupeNewFiles, describeGroups } = require('./dedupe');
  const log = (text) => broadcast({ type: 'stdout', text: text + '\n' });
  const stopped = () => !!job._isKilledByUser;
  const tools = { ffmpeg: getFfmpegPath(), ffprobe: getFfprobePath(), cacheDir: path.join(path.dirname(require('./settings-store').settingsFilePath), 'duplicate-cache') };
  try {
    if (Array.isArray(opts.remove)) {
      if (mode === 'list') throw new Error('Choose to move or delete.');
      removeReviewed(path.resolve(dir), opts.remove, mode, log, stopped);
    } else {
      const groups = new Map();
      const found = await dedupeNewFiles({
        dir, before: new Set(), mode, keepFirst: !!opts.keepFirst, across: true, depth: opts.subfolders ? Infinity : 0,
        ...tools, log, stopped, groups
      });
      if (!found) log('✔ [Duplicates] No duplicates found.');
      if (mode === 'list' && groups.size && !stopped()) {
        // shortcut: the review screen holds the first 200 matches; scan again after clearing them for the rest
        const shown = await describeGroups([...groups].slice(0, 200), { ...tools, stopped });
        reviewable.set(path.resolve(dir), shown);
        broadcast({ type: 'groups', groups: shown });
      }
    }
    broadcast({ type: 'exit', code: job._isKilledByUser ? null : 0 });
  } finally {
    activeProcs.delete(id);
  }
}

module.exports = {
  runDuplicates: guard(gateRunner('runDuplicates', runDuplicates)),
  runLivestream: guard(gateRunner('runLivestream', withLinkCheck(withDedupe(runLivestream)))),
  runYtdlp: guard(gateRunner('runYtdlp', withLinkCheck(withDedupe(runYtdlp)))),
  runBatch: guard(gateRunner('runBatch', withLinkCheck(withDedupe(runBatch)))),
  runM3u8: guard(gateRunner('runM3u8', withLinkCheck(withDedupe(runM3u8)))),
  runGalleryDl: guard(gateRunner('runGalleryDl', withLinkCheck(withDedupe(runGalleryDl)))),
  runSplitter: guard(gateRunner('runSplitter', runSplitter)),
  runConcatenator: guard(gateRunner('runConcatenator', runConcatenator)),
  runMerger: guard(gateRunner('runMerger', runMerger)),
  checkConcatFiles,
  runEncoder: guard(gateRunner('runEncoder', runEncoder)),
  runIaUpload: guard(gateRunner('runIaUpload', runIaUpload)),
  runIaEdit: guard(gateRunner('runIaEdit', runIaEdit)),
  runIaDownload: guard(gateRunner('runIaDownload', runIaDownload)),
  buildAria2Input,
  createAria2Formatter,
  checkIaAuth,
  runIaConfigure,
  unlinkIa,
  pauseProc,
  resumeProc,
  stopProc,
  stopAll,
  getActiveTaskCount,
  getBestH264Encoder,
  getBestVideoEncoder,
  smartCutClip,
  splitSpaceNeeded
};