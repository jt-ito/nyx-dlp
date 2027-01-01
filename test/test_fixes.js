// IA uploads (same names, dash names, Stop between retries, stoppable check), temp folder sweep, update download.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const cp = require('child_process');
const { EventEmitter } = require('events');
// `ia` is faked: every upload attempt fails, and the arguments are kept
const spawns = [];
cp.spawn = (exe, args) => {
  spawns.push(args);
  const child = Object.assign(new EventEmitter(), { pid: 999999, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  setImmediate(() => child.emit('close', 1));
  return child;
};
const ensureIaPath = require.resolve('../lib/ensure-ia');
require(ensureIaPath);
require.cache[ensureIaPath].exports.ensureIa = async () => {};
const { filesToUpload } = require('../lib/ia-skip');
const { downloadAppUpdateFile } = require('../lib/update-download');
const runners = require('../lib/runners');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-fixes-'));
  try {
    const at = (...n) => path.join(dir, ...n);
    for (const d of ['a', 'b']) { fs.mkdirSync(at(d)); fs.writeFileSync(at(d, 'v.mp4'), d); }
    const out = [];
    const code = await new Promise((resolve) => runners.runIaUpload({ identifier: 'item', files: [at('a', 'v.mp4'), at('b', 'v.mp4')] },
      (d) => { out.push(d.text || ''); if (d.type === 'exit') resolve(d.code); }));
    assert.strictEqual(code, 1);
    assert(out.join('').includes('both named "v.mp4"'), 'same name is refused');

    // Stop between two attempts must not start the next one; "-name" must not look like an option
    fs.writeFileSync(at('a', '-dash.mp4'), 'z');
    const stoppedCode = await new Promise((resolve) => {
      let pid = null;
      runners.runIaUpload({ identifier: 'item', files: [at('a', '-dash.mp4')], resumable: false }, (d) => {
        if (d.type === 'pid') pid = d.pid;
        if (/Retrying in 5 seconds/.test(d.text || '')) setTimeout(() => runners.stopProc(pid), 200);
        if (d.type === 'exit') resolve(d.code);
      });
    });
    assert.strictEqual(stoppedCode, null);
    assert.strictEqual(spawns.length, 1, 'no second attempt after Stop');
    assert(spawns[0].includes('./-dash.mp4') && !spawns[0].includes('--keep-directories'), spawns[0].join(' '));

    const logs = [];
    const item = async () => ({ text: JSON.stringify({ files: [{ name: 'v.mp4', size: '99', sha1: 'x' }] }) });
    await filesToUpload('x', [at('a', 'v.mp4')], (t) => logs.push(t), item);
    assert(logs.some((t) => /will be replaced/.test(t)), 'replacing is announced');
    assert.deepStrictEqual(await filesToUpload('x', [at('a', 'v.mp4')], () => {}, item, () => true), [], 'stop ends the check');

    const server = http.createServer((q, res) => {
      res.writeHead(200, { 'content-length': 1000 });
      if (q.url === '/ok') return res.end('x'.repeat(1000));
      res.write('x'.repeat(100));
      if (q.url === '/drop') setTimeout(() => res.socket.destroy(), 50);
    });
    await new Promise((r) => server.listen(0, r));
    const get = (p) => downloadAppUpdateFile(`http://127.0.0.1:${server.address().port}${p}`, at('up'), 'setup.exe', '0', null, 500);
    assert.strictEqual(fs.statSync((await get('/ok')).filePath).size, 1000);
    await assert.rejects(get('/drop'), /dropped|aborted|socket/i);
    await assert.rejects(get('/stall'), /timed out/);
    assert(!fs.existsSync(at('up', 'setup.exe')), 'no partial installer left behind');
    server.closeAllConnections();
    server.close();
    console.log('ALL FIX TESTS PASSED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
