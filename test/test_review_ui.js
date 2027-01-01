// Headless Electron test: stopped downloads reach History, Batch "Retry Failed", and the Duplicate Finder
// review screen. Real index.html and preload.js, main-process side stubbed.
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
// Own profile: settings left by earlier tests would otherwise change what is recorded.
app.setPath('userData', fs.mkdtempSync(path.join(require('os').tmpdir(), 'nyx-ui-')));

let failures = 0;
function assert(desc, ok, detail = '') {
  if (ok) console.log(`  ✔ [PASS] ${desc}`);
  else { console.error(`  ✖ [FAIL] ${desc}${detail ? ` (${detail})` : ''}`); failures++; }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

app.whenReady().then(async () => {
  console.log('\n======================================================');
  console.log(' Stopped History, Retry Failed, Review Screen ');
  console.log('======================================================\n');

  // In-memory stand-ins for the main-process pieces this feature touches.
  let history = [{ id: 'normal-1', date: new Date().toISOString(), tool: 'yt-dlp', name: 'Finished one', source: 'https://example.com/a', output: 'D:\\x', status: 'success' }];
  const ytRuns = [], stops = [], pauses = [];
  ipcMain.handle('get-history', () => history);
  ipcMain.handle('add-history', (_e, entry) => { history.unshift(entry); return true; });
  ipcMain.handle('delete-history-item', (_e, id) => { history = history.filter(h => h.id !== id); return true; });
  ipcMain.on('run-ytdlp', (_e, opts) => ytRuns.push(opts));
  const batchRuns = [];
  const iaDlRuns = [];
  ipcMain.on('run-ia-download', (_e, opts) => iaDlRuns.push(opts));
  const dupRuns = [];
  ipcMain.on('run-duplicates', (_e, opts) => dupRuns.push(opts));
  const taskbar = [];
  ipcMain.on('set-taskbar-progress', (_e, d) => taskbar.push(d));
  ipcMain.on('run-batch', (_e, opts) => batchRuns.push(opts));
  ipcMain.on('stop-script', (_e, d) => stops.push(d));
  ipcMain.on('pause-script', (_e, d) => pauses.push(d));

  const win = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  const errors = [];
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 3 && !/No handler registered/.test(message)) errors.push(message); });
  await win.loadFile(path.join(__dirname, '..', 'index.html'));
  await sleep(1500);
  const run = (code) => win.webContents.executeJavaScript(code);
  const fromMain = (channel, data) => win.webContents.send(channel, data);

  const fill = (id, v) => run(`(() => { const el = document.getElementById('${id}'); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', { bubbles: true })); return 0; })()`);
  const click = async (sel) => { await run(`document.querySelector(${JSON.stringify(sel)}).click(); 0`); await sleep(400); };

  console.log('1. A stopped download is recorded...');
  await click('.nav-item[data-tab="ytdlp"]');
  await fill('yd-url', 'https://www.youtube.com/watch?v=abcDEF12345');
  await fill('yd-output', 'D:\\Downloads');
  await click('#yd-run');
  fromMain('ytdlp-output', { type: 'pid', pid: 1 });
  await sleep(200);
  await click('#yd-stop');
  fromMain('ytdlp-output', { type: 'exit', code: null });
  await sleep(400);
  assert('one entry marked stopped', history.length === 2 && history[0].status === 'stopped' && history[0].tool === 'yt-dlp', JSON.stringify(history.map((h) => [h.tool, h.status])));

  console.log('\n1b. The link typed while a run is going is not the one recorded; History search and Download Again...');
  await click('.nav-item[data-tab="ytdlp"]');
  await fill('yd-url', 'https://example.com/first');
  await click('#yd-run');
  fromMain('ytdlp-output', { type: 'pid', pid: 9 });
  await fill('yd-url', 'https://example.com/next');
  fromMain('ytdlp-output', { type: 'exit', code: 0 });
  await sleep(400);
  assert('the running link is recorded', history[0].source === 'https://example.com/first', history[0].source);
  await click('.nav-item[data-tab="history"]');
  await fill('history-search', 'first');
  await sleep(400);
  assert('search narrows the list', (await run(`document.querySelectorAll('.history-card-wrap').length`)) === 1);
  await click('.history-again-btn');
  assert('Download Again fills the form without starting', (await run(`document.getElementById('yd-url').value`)) === 'https://example.com/first' && ytRuns.length === 2, String(ytRuns.length));

  console.log('\n2. Retry Failed re-runs only the failed Batch links...');
  await click('.nav-item[data-tab="batch"]');
  await fill('batch-urls', 'https://example.com/1\nhttps://example.com/2');
  await fill('batch-output', 'D:\\Downloads');
  await click('#batch-run');
  fromMain('batch-output', { type: 'pid', pid: 2 });
  const line = (text) => fromMain('batch-output', { type: 'stdout', text: text + '\n' });
  line('[1/2] Processing: https://example.com/1');
  line('[Batch] Finished processing: https://example.com/1');
  line('[2/2] Processing: https://example.com/2');
  line('[Batch] Download failed: https://example.com/2');
  fromMain('batch-output', { type: 'exit', code: 0 });
  await sleep(400);
  await click('#batch-status-btn');
  assert('Retry Failed is offered', !(await run(`document.getElementById('batch-retry-failed').classList.contains('hidden')`)));
  await click('#batch-retry-failed');
  assert('only the failed link is sent again', batchRuns.length === 2 && JSON.stringify(batchRuns[1].urls) === '["https://example.com/2"]', JSON.stringify(batchRuns.map((b) => b.urls)));
  fromMain('batch-output', { type: 'exit', code: 0 });
  await sleep(300);

  console.log('\n3. Review screen...');
  await click('.nav-item[data-tab="duplicates"]');
  await fill('dup-dir', 'D:\\Pics');
  await run(`document.getElementById('dup-action').value = 'list'; 0`);
  await click('#dup-run');
  fromMain('duplicates-output', { type: 'groups', groups: [[{ path: 'D:\\Pics\\big.png', size: 2000000, width: 640, height: 480, thumb: '' }, { path: 'D:\\Pics\\<img src=x>.png', size: 900, width: 320, height: 240, thumb: '' }]] });
  fromMain('duplicates-output', { type: 'exit', code: 0 });
  await sleep(300);
  await click('#dup-review');
  assert('file names are text, not HTML', await run(`!document.querySelector('#dup-review-list img') && document.getElementById('dup-review-list').textContent.includes('<img src=x>.png')`));
  assert('the copy is ticked, the suggested keeper is not', await run(`JSON.stringify([...document.querySelectorAll('#dup-review-list input')].map((b) => b.checked)) === '[false,true]'`));
  await run(`document.querySelector('#dup-review-list input').checked = true; 0`);
  await click('#dup-review-move');
  assert('cannot remove every copy', dupRuns.length === 1 && (await run(`document.getElementById('dup-review-error').textContent`)).includes('Untick'));
  await run(`document.querySelector('#dup-review-list input').checked = false; 0`);
  await click('#dup-review-move');
  assert('only the ticked file is sent', dupRuns.length === 2 && dupRuns[1].action === 'move' && JSON.stringify(dupRuns[1].remove) === JSON.stringify(['D:\\Pics\\<img src=x>.png']), JSON.stringify(dupRuns[1]));

  assert('no renderer errors', !errors.filter((e) => !/fonts\.googleapis/.test(e)).length, errors.join(' | '));
  console.log(failures ? `\n${failures} FAILED` : '\nALL UI TESTS PASSED');
  app.exit(failures ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(1); }); // a thrown error must fail, not hang
