// An entry saved as "running" belongs to a run that the app never got to finish (crash, force close,
// power loss). Called once at launch, when nothing can be running yet, it relabels those entries
// "interrupted" so the history can tell them apart from a run the user stopped on purpose.
const fs = require('fs');
const { writeFileAtomic } = require('./safe-write');

function markInterruptedHistory(file) {
  try {
    if (!fs.existsSync(file)) return 0;
    const history = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(history)) return 0;
    let n = 0;
    for (const h of history) if (h && h.status === 'running') { h.status = 'interrupted'; n++; }
    if (n) writeFileAtomic(file, JSON.stringify(history, null, 2));
    return n;
  } catch (_) { return 0; }
}

module.exports = { markInterruptedHistory };
