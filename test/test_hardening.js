// Guards on the doors into this computer, and on the user's saved files.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-hard-'));
process.env.APPDATA = dir; process.env.XDG_CONFIG_HOME = dir; process.env.HOME = dir;
process.env.NYX_TEST = '1';

(async () => {
  const historyStore = require('../lib/history-store');
  const file = path.join(dir, 'history.json');
  historyStore.add(file, { id: 'a', savedPaused: true });
  historyStore.add(file, { id: 'b' });
  historyStore.clear(file);
  assert.deepStrictEqual(historyStore.list(file).map(h => h.id), ['a'], 'clear keeps paused downloads');
  fs.writeFileSync(file, '[{"id":');
  historyStore.add(file, { id: 'c' });
  assert.strictEqual(fs.readFileSync(`${file}.bad`, 'utf8'), '[{"id":', 'unreadable history is kept');
  assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);

  const bot = require('../lib/discord-bot');
  bot.discordRequest = async (url) => url === '/users/@me' ? { id: '9' } : { id: '9', owner: { id: '1' } };
  assert.strictEqual(await bot.isOwner('1'), true);
  assert.strictEqual(await bot.isOwner('2'), false);
  assert.strictEqual(await bot.isOwner(undefined), false);

  const { githubSha256 } = require('../lib/download-helper');
  const hex = 'a'.repeat(64);
  const api = async (u) => { assert(u.endsWith('/repos/o/r/releases/latest'), u); return JSON.stringify({ assets: [{ name: 't.zip', digest: `sha256:${hex}` }] }); };
  assert.strictEqual(await githubSha256('https://github.com/o/r/releases/latest/download/t.zip', api), hex);
  assert.strictEqual(await githubSha256('https://example.com/t.zip', api), null);

  const runners = require('../lib/runners');
  for (const url of ['--exec=calc', '"--exec=calc"']) {
    const seen = [];
    await runners.runYtdlp({ url, outputDir: dir }, m => seen.push(m));
    assert(seen.some(m => /cannot start with/.test(m.text || '')), url);
  }

  for (const bad of [null, { url: 123 }, { url: 'http://a.test', extraArgs: 5 }]) {
    for (const name of ['runYtdlp', 'runM3u8', 'runLivestream', 'runEncoder']) {
      const seen = [];
      await runners[name](bad, m => seen.push(m)); // must not throw
    }
  }

  const server = require('../server');
  const errors = [];
  server.startServer({ port: 0, pass: 'secret', onError: m => errors.push(m) }, path.join(__dirname, '..'));
  assert.strictEqual(errors.length, 1, 'the old default password is refused');

  const port = 39000 + Math.floor(Math.random() * 1000);
  await new Promise(r => server.startServer({ port, pass: 'long-enough', onListening: r }, path.join(__dirname, '..')));
  const login = (password) => fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', body: JSON.stringify({ username: 'admin', password }) }).then(r => r.status);
  const settingsStore = require('../lib/settings-store');
  settingsStore.updateSetting('discordToken', 'SECRET-TOKEN');
  const res = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'long-enough' }) });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', body: 'a'.repeat(1e6) }), 'a huge login is cut off');

  const WebSocket = require('ws');
  const connect = (origin) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { cookie, ...(origin && { origin }) } });
    const got = [];
    ws.on('message', m => got.push(String(m)));
    ws.on('open', () => resolve({ ws, got }));
    ws.on('error', () => resolve(null));
  });
  assert.strictEqual(await connect('http://evil.example'), null, 'other sites cannot open the socket');
  const own = await connect(`http://127.0.0.1:${port}`);
  own.ws.send(JSON.stringify({ type: 'ipc-invoke', id: 1, channel: 'get-discord-bot-status' }));
  await new Promise(r => setTimeout(r, 500));
  assert(own.got.join().includes('"hasSavedToken":true'));
  assert(!own.got.join().includes('SECRET-TOKEN'), 'the bot token is never sent to a browser');
  own.ws.close();

  for (let i = 0; i < 5; i++) assert.strictEqual(await login('wrong'), 401);
  assert.strictEqual(await login('long-enough'), 429, 'locked after five wrong tries');
  server.stopServer();

  console.log('ALL HARDENING TESTS PASSED');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
