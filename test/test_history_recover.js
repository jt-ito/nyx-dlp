const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { markInterruptedHistory } = require('../lib/history-recover');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyx-hist-'));
const file = path.join(dir, 'history.json');
assert.strictEqual(markInterruptedHistory(file), 0, 'a missing file is fine');

fs.writeFileSync(file, JSON.stringify([
  { id: 'a', status: 'running' }, { id: 'b', status: 'stopped' }, { id: 'c', status: 'success' },
  { id: 'd', status: 'running' }, { id: 'e', status: 'failed' }
]));
assert.strictEqual(markInterruptedHistory(file), 2);
const got = Object.fromEntries(JSON.parse(fs.readFileSync(file, 'utf8')).map(h => [h.id, h.status]));
assert.deepStrictEqual(got, { a: 'interrupted', b: 'stopped', c: 'success', d: 'interrupted', e: 'failed' });
console.log('PASS: only runs left "running" become "interrupted"; a manual stop stays "stopped"');

fs.writeFileSync(file, 'not json');
assert.strictEqual(markInterruptedHistory(file), 0, 'a damaged file is left alone');
assert.strictEqual(fs.readFileSync(file, 'utf8'), 'not json');
console.log('PASS: a damaged history file is not touched');

fs.rmSync(dir, { recursive: true, force: true });
console.log('\n ✔ ALL HISTORY-RECOVER TESTS PASSED');
