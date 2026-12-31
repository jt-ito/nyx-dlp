const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { listMedia, dedupeNewFiles } = require('../lib/dedupe');
const vendor = require('../lib/ensure-ffmpeg');

const ffmpeg = process.env.FFMPEG || vendor.getFfmpegPath();
const ffprobe = process.env.FFPROBE || vendor.getFfprobePath();
try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore' }); } catch (_) {
  console.log('SKIP: ffmpeg is not installed, duplicate detection not tested');
  process.exit(0);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-dupe-'));
const ff = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-y', ...args]);
const at = (n) => path.join(dir, n);
const video = (n, src, tone, ...extra) => ff('-f', 'lavfi', '-i', `${src}=size=320x240:rate=15:duration=6`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=6,volume='${tone}':eval=frame`, '-pix_fmt', 'yuv420p', ...extra, at(n));
const image = (n, src, ...extra) => ff('-f', 'lavfi', '-i', `${src}=size=640x480`, '-frames:v', '1', ...extra, at(n));

(async () => {
  video('clip.mp4', 'testsrc2', '1');
  image('photo.png', 'testsrc2');
  const before = new Set(listMedia(dir));

  video('clip_1.mp4', 'testsrc2', '1', '-crf', '32', '-vf', 'scale=240:180');   // same video, smaller re-encode
  video('other-picture.mp4', 'smptebars', '1');
  video('other-sound.mp4', 'testsrc2', 'if(lt(mod(t,1),0.5),1,0.1)');           // same picture, different sound
  ff('-i', at('photo.png'), '-vf', 'scale=320:240', at('photo-small.jpg'));   // a smaller re-save
  image('captioned.png', 'testsrc2', '-vf', 'drawbox=x=200:y=380:w=240:h=50:color=white:t=fill');
  image('different.png', 'smptebars');
  image('small-mark.png', 'testsrc2', '-vf', 'drawbox=x=300:y=400:w=40:h=20:color=white:t=fill');

  const logs = [];
  const found = await dedupeNewFiles({ dir, before, mode: 'move', ffmpeg, ffprobe, log: (t) => logs.push(t) });
  console.log(logs.join('\n'));
  assert.deepStrictEqual(fs.readdirSync(at('Duplicates')).sort(), ['clip_1.mp4', 'photo-small.jpg']);
  assert.strictEqual(found, 2);
  assert(fs.existsSync(at('clip.mp4')) && fs.existsSync(at('photo.png')), 'the originals stay');

  const again = new Set(listMedia(dir));
  fs.copyFileSync(at('photo.png'), at('photo_1.png'));
  assert.strictEqual(await dedupeNewFiles({ dir, before: again, mode: 'delete', ffmpeg, ffprobe, log: () => {} }), 1);
  assert(!fs.existsSync(at('photo_1.png')) && fs.existsSync(at('photo.png')), 'delete removes the new copy only');

  // a better copy arriving later replaces the first one and takes its name
  for (const mode of ['move', 'delete']) {
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
    video('clip.mp4', 'testsrc2', '1', '-crf', '32', '-vf', 'scale=240:180');
    const low = fs.statSync(at('clip.mp4')).size;
    const had = new Set(listMedia(dir));
    video('clip_1.mp4', 'testsrc2', '1');
    const high = fs.statSync(at('clip_1.mp4')).size;
    assert.strictEqual(await dedupeNewFiles({ dir, before: had, mode, ffmpeg, ffprobe, log: () => {} }), 1);
    assert.strictEqual(fs.statSync(at('clip.mp4')).size, high, 'the higher quality copy is kept under the first name');
    assert(!fs.existsSync(at('clip_1.mp4')));
    if (mode === 'move') assert.strictEqual(fs.statSync(path.join(dir, 'Duplicates', 'clip.mp4')).size, low);
    else assert(!fs.existsSync(at('Duplicates')));
  }
  // "always keep the original": a better copy arriving later is the one removed
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
  video('clip.mp4', 'testsrc2', '1', '-crf', '32', '-vf', 'scale=240:180');
  const first = fs.statSync(at('clip.mp4')).size;
  const had = new Set(listMedia(dir));
  video('clip_1.mp4', 'testsrc2', '1');
  assert.strictEqual(await dedupeNewFiles({ dir, before: had, mode: 'delete', keepFirst: true, ffmpeg, ffprobe, log: () => {} }), 1);
  assert(!fs.existsSync(at('clip_1.mp4')) && fs.statSync(at('clip.mp4')).size === first);

  // Duplicate Finder: whole folder, across subfolders only when asked, "list" changes nothing
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  image('a.png', 'testsrc2');
  fs.copyFileSync(at('a.png'), at('sub/b.png'));
  fs.utimesSync(at('a.png'), new Date(2000, 0, 1), new Date(2000, 0, 1));
  const scan = (extra) => dedupeNewFiles({ dir, before: new Set(), across: true, ffmpeg, ffprobe, log: () => {}, ...extra });
  assert.strictEqual(await scan({ mode: 'delete', depth: 0 }), 0, 'subfolders are left alone');
  assert.strictEqual(await scan({ mode: 'list' }), 1);
  assert(fs.existsSync(at('a.png')) && fs.existsSync(at('sub/b.png')), 'list changes nothing');
  assert.strictEqual(await scan({ mode: 'delete', stopped: () => true }), 0, 'stop removes nothing');
  assert.strictEqual(await scan({ mode: 'move' }), 1);
  assert(fs.existsSync(at('a.png')) && fs.existsSync(at('sub/Duplicates/b.png')));

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('\n ✔ ALL DEDUPE TESTS PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
