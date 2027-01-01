// Leaves out files archive.org already has in the item, and the same file picked twice. Exact copies only
// (size and SHA-1), so nothing is skipped on a guess. Folders are uploaded as they are.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fetchText } = require('./net-fetch');

const sha1 = (file, stopped) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha1');
  const rs = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  rs.on('error', reject).on('data', (c) => { h.update(c); if (stopped()) rs.destroy(new Error('Stopped')); }).on('end', () => resolve(h.digest('hex')));
});

async function filesToUpload(identifier, files, log, fetcher = fetchText, stopped = () => false) {
  let remote = [];
  try {
    const { text } = await fetcher(`https://archive.org/metadata/${encodeURIComponent(identifier)}`, { retries: 3 });
    remote = JSON.parse(text).files || [];
  } catch (e) {
    log(`⚠ Could not read what the item already has (${e.message}); uploading everything.`);
  }
  const stats = files.map((f) => { try { const st = fs.statSync(f); return st.isFile() ? st.size : -1; } catch (_) { return -1; } });
  const hashes = new Map(); // content already covered in this run
  const out = [];
  for (let i = 0; i < files.length && !stopped(); i++) {
    const file = files[i], size = stats[i];
    const there = remote.filter((r) => Number(r.size) === size && r.sha1);
    // hashing a large video takes a while: only when something of the same size could match it
    if (size <= 0 || (!there.length && stats.filter((s) => s === size).length < 2)) {
      if (size >= 0 && remote.some((r) => r.name === path.basename(file))) log(`⚠ ${path.basename(file)} is already in the item with different content. It will be replaced.`);
      out.push(file);
      continue;
    }
    let hash;
    try { hash = await sha1(file, stopped); } catch (_) { out.push(file); continue; }
    const match = there.find((r) => r.sha1 === hash);
    if (match) { log(`Skipping ${path.basename(file)}: the item already has it as ${match.name}.`); continue; }
    if (hashes.has(hash)) { log(`Skipping ${path.basename(file)}: same file as ${hashes.get(hash)}.`); continue; }
    if (remote.some((r) => r.name === path.basename(file))) log(`⚠ ${path.basename(file)} is already in the item with different content. It will be replaced.`);
    hashes.set(hash, path.basename(file));
    out.push(file);
  }
  return out;
}

module.exports = { filesToUpload };
