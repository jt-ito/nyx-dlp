// Clicks through the /nyx menu against a fake Discord and checks limits and what gets run.
const assert = require('assert');
const { handlePanel } = require('../lib/discord-panel');

const sent = [], ran = [], stopped = [];
const bot = {
  activeJobs: new Map([['t', { id: 'j1', pid: 42, command: 'ytdlp' }]]),
  discordRequest: async (url, method, body) => { sent.push(body); },
  executeCommand: async (tool, options) => { ran.push([tool, options]); }
};
let n = 0;
const click = async (type, data) => {
  await handlePanel(bot, { id: `i${++n}`, token: 'x', type, data }, (pid) => stopped.push(pid));
  return sent[sent.length - 1];
};
const fits = (body) => {
  const d = body.data || {};
  assert((d.components || []).length <= 5, 'at most 5 rows');
  for (const r of d.components || []) {
    for (const c of r.components || []) assert(!c.custom_id || c.custom_id.length <= 100);
    assert((r.components || []).length <= 5);
    if (r.type === 18) assert(r.label.length <= 45, r.label);
  }
  if (d.title) assert(d.title.length <= 45, d.title);
  return body;
};
const submit = (tool, values) => click(5, { custom_id: `nyx:form:${tool}`, components: Object.entries(values).map(([custom_id, value]) => ({ type: 18, component: { custom_id, value } })) });

(async () => {
  fits(await click(2, { name: 'nyx' }));
  for (const tool of ['ytdlp', 'livestream', 'm3u8', 'gallerydl', 'batch', 'splitter', 'concat', 'encoder', 'ia']) {
    assert.strictEqual(fits(await click(3, { custom_id: `nyx:open:${tool}` })).type, 9);
  }
  const screen = fits(await submit('ytdlp', { url: 'https://example.com/v', start_time: '' }));
  const [set, start] = [screen.data.components[0].components[0], screen.data.components[2].components[0]];
  await click(3, { custom_id: set.custom_id, values: ['bestaudio/best'] });
  await click(3, { custom_id: start.custom_id });
  assert.deepStrictEqual(ran.pop(), ['ytdlp', { url: 'https://example.com/v', format: 'bestaudio/best' }]);
  await click(3, { custom_id: start.custom_id });
  assert.strictEqual(ran.length, 0, 'Start works once');

  await submit('ia', { identifier: 'some-item' });
  assert.deepStrictEqual(ran.pop(), ['ia', { action: 'download', identifier: 'some-item' }]);
  await click(3, { custom_id: 'nyx:stop:j1' });
  assert.deepStrictEqual(stopped, [42]);
  console.log('ALL DISCORD PANEL TESTS PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
