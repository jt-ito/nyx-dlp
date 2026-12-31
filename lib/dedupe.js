// Duplicate check for finished downloads: a new file that looks (and, for video, sounds) the same as one
// already in its folder is moved to a "Duplicates" folder or deleted. The higher quality copy is the one kept.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const IMAGE = /\.(jpe?g|png|webp|bmp)$/i;
const VIDEO = /\.(mp4|mkv|webm|mov|m4v|ts|flv)$/i;
const MEDIA = /\.(jpe?g|png|webp|bmp|gif|mp4|mkv|webm|mov|m4v|ts|flv)$/i; // gif: exact copies only
const FOLDER = 'Duplicates';

function listMedia(dir, depth = 4, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0 && e.name !== FOLDER && !e.name.startsWith('.')) listMedia(p, depth - 1, out); }
    else if (MEDIA.test(e.name)) out.push(p);
  }
  return out;
}

const run = (exe, args) => new Promise((resolve, reject) => {
  execFile(exe, args, { encoding: 'buffer', maxBuffer: 1 << 22, windowsHide: true, timeout: 60000 }, (err, out) => (err ? reject(err) : resolve(out)));
});

function sha1(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

// 64x64 pixels: nearly equal on average, and few that differ a lot (catches a changed caption or mark).
// Photos allow fewer of those than video frames, which a re-encode blurs and which also need the same sound.
function samePicture(a, b, maxBig) {
  if (!a.length || a.length !== b.length) return false;
  let sum = 0, big = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    sum += d;
    // most pairs differ a lot: stop as soon as they cannot match (a folder scan compares thousands)
    if (d > 32 && ++big > maxBig * a.length) return false;
    if (sum > 3 * a.length) return false;
  }
  return true;
}

// Loudness per 100 ms. Keeps apart two videos with the same picture but different sound.
function sameSound(a, b) {
  const n = Math.min(a.length, b.length);
  if (Math.abs(a.length - b.length) > 2) return false;
  let diff = 0, sum = 0;
  for (let i = 0; i < n; i++) { diff += Math.abs(a[i] - b[i]); sum += Math.max(a[i], b[i]); }
  return sum / (n || 1) < 50 || diff / sum < 0.15;
}

function loudness(pcm) {
  const out = [];
  for (let start = 0; start + 1600 <= pcm.length; start += 1600) {
    let s = 0;
    for (let i = start; i < start + 1600; i += 2) { const v = pcm.readInt16LE(i); s += v * v; }
    out.push(Math.sqrt(s / 800));
  }
  return out;
}

function createComparer({ ffmpeg, ffprobe }) {
  const cache = new Map();
  const memo = (key, fn) => { if (!cache.has(key)) cache.set(key, fn()); return cache.get(key); };

  const probe = (f) => memo(`probe ${f}`, async () => {
    const info = JSON.parse(await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', f]));
    const video = (info.streams || []).find((s) => s.codec_type === 'video') || {};
    return { duration: parseFloat(info.format && info.format.duration) || 0, ratio: video.width / video.height, pixels: video.width * video.height || 0, audio: (info.streams || []).some((s) => s.codec_type === 'audio') };
  });
  const frame = (f, at) => memo(`frame ${at} ${f}`, () => run(ffmpeg, ['-v', 'error', ...(at === null ? [] : ['-ss', String(at)]), '-i', f, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=64:64:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']));
  const sound = (f, at) => memo(`sound ${at} ${f}`, async () => loudness(await run(ffmpeg, ['-v', 'error', '-ss', String(at), '-t', '4', '-i', f, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'])));

  // Is `file` a better copy than `other`? More pixels wins, then a clearly bigger file (higher bitrate).
  // shortcut: size is a poor guide across codecs (AV1 beats a bigger H.264); weigh the codec if that bites.
  async function isBetter(file, other) {
    const size = fs.statSync(file).size, otherSize = fs.statSync(other).size;
    if (!IMAGE.test(file) && !VIDEO.test(file)) return false;
    const a = await probe(file), b = await probe(other);
    if (a.duration < b.duration - 0.25) return false; // never trade for a copy that is cut short
    if (a.pixels !== b.pixels) return a.pixels > b.pixels;
    return size > otherSize * 1.05;
  }

  async function isDuplicate(file, other) {
    const size = fs.statSync(file).size;
    if (!size) return false;
    if (size === fs.statSync(other).size && await memo(`sha ${file}`, () => sha1(file)) === await memo(`sha ${other}`, () => sha1(other))) return true;
    const image = IMAGE.test(file) && IMAGE.test(other);
    if (!image && !(VIDEO.test(file) && VIDEO.test(other))) return false;
    const a = await probe(file), b = await probe(other);
    if (!(Math.abs(a.ratio - b.ratio) < 0.01)) return false;
    if (image) return samePicture(await frame(file, null), await frame(other, null), 0.0005);
    if (!a.duration || Math.abs(a.duration - b.duration) > 1 || a.audio !== b.audio) return false;
    // shortcut: five moments are compared, not every frame; compare more if an edit between them ever slips through
    for (const p of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const at = +(a.duration * p).toFixed(2);
      if (!samePicture(await frame(file, at), await frame(other, at), 0.01)) return false;
      if (a.audio && !sameSound(await sound(file, at), await sound(other, at))) return false;
    }
    return true;
  }
  return { isDuplicate, isBetter };
}

function moveAside(file) {
  const dir = path.join(path.dirname(file), FOLDER);
  fs.mkdirSync(dir, { recursive: true });
  const { name, ext } = path.parse(file);
  let dest = path.join(dir, name + ext);
  for (let n = 2; fs.existsSync(dest); n++) dest = path.join(dir, `${name} (${n})${ext}`);
  fs.renameSync(file, dest);
}

// `before` is the set of files listMedia saw when the run started; only files added since are touched.
// The Duplicate Finder passes an empty set (check everything, oldest first) and `across` (any folder).
// mode: 'move', 'delete', or 'list' (report only). keepFirst: never trade the older copy for a better one.
async function dedupeNewFiles({ dir, before, mode, ffmpeg, ffprobe, log, keepFirst = false, across = false, depth, stopped = () => false }) {
  const all = listMedia(dir, depth);
  const age = (f) => { try { return fs.statSync(f).mtimeMs; } catch (_) { return Infinity; } };
  const fresh = all.filter((f) => !before.has(f)).sort((x, y) => age(x) - age(y) || x.length - y.length);
  if (!fresh.length) return 0;
  try { await run(ffmpeg, ['-version']); await run(ffprobe, ['-version']); } catch (_) {
    log('[Duplicates] Check skipped: ffmpeg is not installed.');
    return 0;
  }
  log(`[Duplicates] Checking ${fresh.length} ${across ? '' : 'new '}file(s)...`);
  const { isDuplicate, isBetter } = createComparer({ ffmpeg, ffprobe });
  const kept = all.filter((f) => before.has(f));
  const name = (f) => (across ? path.relative(dir, f) : path.basename(f));
  const breathe = () => new Promise((resolve) => setImmediate(resolve)); // lets the app stay responsive and take Stop
  let found = 0, done = 0, compared = 0;
  // shortcut: every file is compared with every kept one; group by shape and length first if big folders are slow
  for (const file of fresh) {
    if (++done % 100 === 0) log(`[Duplicates] ${done} of ${fresh.length} checked...`);
    await breathe();
    let original = null;
    for (const other of kept) {
      if (stopped()) return found;
      if (++compared % 200 === 0) await breathe();
      if (!across && path.dirname(other) !== path.dirname(file)) continue;
      try { if (await isDuplicate(file, other)) { original = other; break; } } catch (_) { /* unreadable: not a match */ }
    }
    if (stopped()) return found;
    if (!original) { kept.push(file); continue; }
    let better = false;
    if (!keepFirst) try { better = await isBetter(file, original); } catch (_) { /* unsure: keep the one already there */ }
    const [keep, drop] = better ? [file, original] : [original, file];
    if (mode === 'list') {
      found++;
      log(`✔ [Duplicates] ${name(drop)} is a copy of ${name(keep)}. Would keep ${name(keep)}.`);
      if (better) kept[kept.indexOf(original)] = file;
      continue;
    }
    try {
      // another download finishing in this folder may already have dealt with these two
      if (!fs.existsSync(keep) || !fs.existsSync(drop)) continue;
      if (mode === 'delete') fs.unlinkSync(drop); else moveAside(drop);
      found++;
      log(`✔ [Duplicates] ${name(file)} is the same as ${name(original)}: kept the ${better ? 'new, higher quality' : 'first'} copy, ${mode === 'delete' ? 'deleted the other' : `moved the other to the ${FOLDER} folder`}.`);
    } catch (e) {
      log(`⚠ [Duplicates] Could not ${mode} ${name(drop)}: ${e.message}`);
      continue;
    }
    if (!better) continue;
    // after a download the better copy takes over the first one's name, so nothing that expects that name breaks
    let now = file;
    if (!across) {
      const named = path.join(path.dirname(original), path.parse(original).name + path.extname(file));
      try { if (!fs.existsSync(named)) { fs.renameSync(file, named); now = named; } } catch (_) { /* keeps its own name */ }
    }
    kept[kept.indexOf(original)] = now;
  }
  log(`${across ? '✔ ' : ''}[Duplicates] Done: ${found} duplicate(s).`);
  return found;
}

module.exports = { listMedia, dedupeNewFiles };
