// Review screen rules (only scanned files, never every copy), sidecars, fingerprint cache, IA skip.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { dedupeNewFiles, removeCopy } = require('../lib/dedupe');
const { filesToUpload } = require('../lib/ia-skip');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-review-'));
  try {
    const at = (n) => path.join(dir, n);
    fs.writeFileSync(at('photo.jpg'), 'x');
    fs.writeFileSync(at('photo.jpg.json'), '{}');
    removeCopy(at('photo.jpg'), 'move');
    assert(fs.existsSync(path.join(dir, 'Duplicates', 'photo.jpg.json')), 'metadata moves with its photo');
    fs.writeFileSync(at('two.jpg'), 'x');
    fs.writeFileSync(at('two.jpg.json'), '{}');
    removeCopy(at('two.jpg'), 'delete');
    assert(!fs.existsSync(at('two.jpg.json')), 'metadata is deleted with its photo');

    for (const n of ['a.bin', 'same.bin']) fs.writeFileSync(at(n), 'content');
    fs.writeFileSync(at('other.bin'), 'CONTENT');
    const sha = crypto.createHash('sha1').update('content').digest('hex');
    const item = async () => ({ text: JSON.stringify({ files: [{ name: 'old.bin', size: '7', sha1: sha }] }) });
    const picked = ['a.bin', 'other.bin'].map(at);
    assert.deepStrictEqual(await filesToUpload('x', picked, () => {}, item), [at('other.bin')], 'already in the item');
    const none = async () => ({ text: '{}' });
    assert.deepStrictEqual(await filesToUpload('x', ['a.bin', 'same.bin', 'other.bin'].map(at), () => {}, none), [at('a.bin'), at('other.bin')], 'picked twice');

    let ffmpeg = true;
    try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch (_) { ffmpeg = false; }
    if (ffmpeg) {
      const pics = at('pics'), cacheDir = at('cache');
      fs.mkdirSync(pics);
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x240', '-frames:v', '1', path.join(pics, 'one.png')]);
      execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(pics, 'one.png'), '-vf', 'scale=640:480', path.join(pics, 'big.png')]);
      const groups = new Map();
      const scan = () => dedupeNewFiles({ dir: pics, before: new Set(), mode: 'list', across: true, depth: 0, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', log: () => {}, cacheDir, groups });
      assert.strictEqual(await scan(), 1);
      assert.deepStrictEqual([...groups], [[path.join(pics, 'big.png'), [path.join(pics, 'one.png')]]], 'the larger copy heads the group');
      assert(fs.readdirSync(cacheDir).length > 0, 'fingerprints are saved');
      groups.clear();
      assert.strictEqual(await scan(), 1, 'same answer from saved fingerprints');

      // the review screen may only remove what the scan reported, and never every copy
      const { runDuplicates } = require('../lib/runners');
      const run = (opts) => new Promise((resolve) => runDuplicates({ folder: pics, ...opts }, (d) => { if (d.type === 'exit') resolve(d.code); }));
      fs.writeFileSync(path.join(pics, 'unrelated.txt'), 'keep me');
      await run({ action: 'list' });
      await run({ action: 'delete', remove: ['one.png', 'big.png', 'unrelated.txt'].map((n) => path.join(pics, n)) });
      assert.strictEqual(fs.readdirSync(pics).length, 3, 'every copy ticked: nothing removed');
      await run({ action: 'delete', remove: [path.join(pics, 'one.png'), path.join(pics, 'unrelated.txt')] });
      assert.deepStrictEqual(fs.readdirSync(pics).sort(), ['big.png', 'unrelated.txt']);
    } else console.log('(ffmpeg not found: scan checks skipped)');
    console.log('ALL REVIEW TESTS PASSED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
