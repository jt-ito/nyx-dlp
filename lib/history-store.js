// The one copy of the history rules, used by the desktop app, the web page and the Discord bot.
// Everything is synchronous so two saves cannot overwrite each other.
const fs = require('fs');
const { writeFileAtomic, keepUnreadable } = require('./safe-write');
const settingsStore = require('./settings-store');

const MAX = 1000;

function read(file) {
  if (!fs.existsSync(file)) return [];
  try {
    const history = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(history)) return history;
  } catch (_) { }
  keepUnreadable(file);
  return [];
}

const write = (file, history) => writeFileAtomic(file, JSON.stringify(history, null, 2));

// Saved paused downloads are unfinished work, not history: they never expire and are never dropped.
function applyRetention(history) {
  const days = parseInt(settingsStore.getSettingValue('history-retention', 'never'), 10);
  if (!(days > 0)) return history;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return history.filter(item => {
    if (item.savedPaused || !item.date) return true;
    const time = new Date(item.date).getTime();
    return isNaN(time) || time >= cutoff;
  });
}

const safely = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };

const list = (file) => safely(() => {
  const all = read(file);
  const kept = applyRetention(all);
  if (kept.length !== all.length) write(file, kept);
  return kept;
}, []);

const add = (file, entry) => safely(() => {
  const save = settingsStore.getSettingValue('save-history', true);
  if (save === false && !(entry && entry.savedPaused)) return false;
  let history = read(file);
  const i = entry && entry.id ? history.findIndex(h => h.id === entry.id) : -1;
  if (i >= 0) history[i] = { ...history[i], ...entry };
  else history.unshift(entry);
  history = applyRetention(history);
  if (history.length > MAX) {
    let room = MAX - history.filter(h => h.savedPaused).length;
    history = history.filter(h => h.savedPaused || room-- > 0);
  }
  write(file, history);
  return true;
}, false);

const clear = (file) => safely(() => {
  write(file, read(file).filter(h => h.savedPaused));
  return true;
}, false);

const remove = (file, idOrDate) => safely(() => {
  if (!fs.existsSync(file)) return false;
  const history = read(file);
  if (typeof idOrDate === 'number') history.splice(idOrDate, 1);
  write(file, typeof idOrDate === 'string' ? history.filter(h => h.id !== idOrDate && h.date !== idOrDate) : history);
  return true;
}, false);

module.exports = { list, add, clear, remove };
