const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { fetchToFile, fetchText, localizePlaylist } = require('../lib/net-fetch');

const body = Buffer.alloc(100000, 7);
const hits = {};
const server = http.createServer((req, res) => {
  const n = hits[req.url] = (hits[req.url] || 0) + 1;
  if (req.url === '/moved') { res.writeHead(302, { Location: '/sub/list' }); return res.end(); }
  if (req.url === '/missing') { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Length': body.length });
  if (n === 1 && req.url.startsWith('/drop')) { res.write(body.subarray(0, 1000)); return setTimeout(() => res.socket.destroy(), 50); }
  if (n === 1 && req.url.startsWith('/stall')) return res.write(body.subarray(0, 1000));   // then silence
  res.end(body);
});

(async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-net-'));
  const opts = { delay: 10, timeout: 500 };

  for (const name of ['drop', 'stall']) {
    await fetchToFile(`${base}/${name}`, path.join(dir, name), opts);
    assert.strictEqual(fs.statSync(path.join(dir, name)).size, body.length, `${name}: the whole file`);
    assert.strictEqual(hits[`/${name}`], 2, `${name}: retried once`);
  }
  console.log('PASS: a dropped or stalled connection is retried until the file is whole');

  assert.strictEqual((await fetchText(`${base}/drop-text`, opts)).text.length, body.length);
  assert.strictEqual((await fetchText(`${base}/moved`, opts)).url, `${base}/sub/list`);
  console.log('PASS: playlist text is retried, and redirects report the final address');

  await assert.rejects(fetchToFile(`${base}/missing`, path.join(dir, 'x'), { ...opts, retries: 2 }), /HTTP 404/);
  await assert.rejects(fetchToFile(`${base}/a`, path.join(dir, 'x'), { ...opts, stopped: () => true }), /Stopped/);

  const lines = await localizePlaylist(['#EXTM3U', `#EXT-X-MAP:URI="${base}/init.mp4"`, `${base}/drop-seg.ts`], path.join(dir, 'part'), opts);
  assert.deepStrictEqual(lines, ['#EXTM3U', '#EXT-X-MAP:URI="part/seg_00000.mp4"', 'part/seg_00001.ts']);
  assert.strictEqual(fs.statSync(path.join(dir, 'part', 'seg_00001.ts')).size, body.length);
  console.log('PASS: playlist segments are saved locally');

  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('\n ✔ ALL NET-FETCH TESTS PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
