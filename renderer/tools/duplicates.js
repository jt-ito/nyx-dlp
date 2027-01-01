/* ── Duplicate Finder ────────────────────────────────────── */
(function () {
  const $ = (id) => document.getElementById(id);
  const log = $('dup-log');
  const runBtn = $('dup-run');
  const stopBtn = $('dup-stop');
  let currentPid = null;

  const running = (on) => {
    runBtn.classList.toggle('hidden', on);
    stopBtn.classList.toggle('hidden', !on);
  };

  const reviewBtn = $('dup-review');
  const modal = $('dup-review-modal');
  const reviewList = $('dup-review-list');
  const reviewError = $('dup-review-error');
  let groups = [];
  let scanned = null; // the folder those matches came from

  // names and paths come from the disk: textContent only, never HTML
  const el = (tag, style, text) => { const n = document.createElement(tag); n.style.cssText = style; if (text) n.textContent = text; return n; };
  function openReview() {
    reviewList.textContent = '';
    reviewError.textContent = '';
    for (const group of groups) {
      const row = el('div', 'display: flex; gap: 12px; overflow-x: auto; flex-shrink: 0; padding: 10px; border: 1px solid var(--border); border-radius: 6px;');
      group.forEach((item, i) => {
        const card = el('label', 'width: 240px; flex-shrink: 0; display: flex; flex-direction: column; gap: 4px; cursor: pointer; font-size: 12px;');
        if (item.thumb) { const img = el('img', 'width: 100%; height: 135px; object-fit: contain; background: var(--bg-input);'); img.src = item.thumb; img.alt = ''; card.appendChild(img); }
        const box = document.createElement('input');
        box.type = 'checkbox'; box.checked = i > 0; box.value = item.path;
        const pick = el('span', 'display: flex; gap: 6px; align-items: center;');
        pick.append(box, el('span', '', i ? 'Remove' : 'Remove (this is the best copy)'));
        const name = el('span', 'word-break: break-all; font-family: var(--font-mono);', item.path.slice(scanned.length).replace(/^[\\/]+/, ''));
        const mb = item.size >= 1048576 ? `${(item.size / 1048576).toFixed(1)} MB` : `${Math.ceil(item.size / 1024)} KB`;
        card.append(pick, name, el('span', 'color: var(--text-muted);', `${item.width ? `${item.width}×${item.height}, ` : ''}${mb}`));
        row.appendChild(card);
      });
      reviewList.appendChild(row);
    }
    modal.style.display = 'flex';
  }
  const closeReview = () => { modal.style.display = 'none'; };

  async function removeTicked(action) {
    const remove = [...reviewList.querySelectorAll('input:checked')].map((b) => b.value);
    const wholeRow = [...reviewList.children].some((row) => !row.querySelector('input:not(:checked)'));
    if (wholeRow) { reviewError.textContent = 'One row has every copy ticked. Untick the one to keep.'; return; }
    if (!remove.length) { reviewError.textContent = 'Nothing is ticked.'; return; }
    const pathErr = isProtectedPath(scanned);
    if (pathErr) { reviewError.textContent = pathErr; return; }
    if (!runBtn.classList.contains('hidden')) {
      closeReview();
      if (action === 'delete' && !await nyxConfirm({ title: 'Delete the ticked files?', message: `${remove.length} file(s) will be permanently deleted.`, confirmText: 'Delete', danger: true })) { openReview(); return; }
      reviewBtn.classList.add('hidden');
      start({ folder: scanned, action, remove, outputDir: scanned }, `▶ ${action === 'delete' ? 'Deleting' : 'Moving'} ${remove.length} file(s)...`);
    }
  }

  function start(opts, title) {
    clearLog(log);
    appendLog(log, title, 'info');
    appendLog(log, `  Folder: ${opts.folder}${opts.subfolders ? ' (and subfolders)' : ''}`, 'cmd');
    appendLog(log, '', 'stdout');
    markBodyStart(log);
    currentPid = null;
    running(true);
    window.api.runDuplicates(opts);
  }

  reviewBtn.addEventListener('click', openReview);
  $('dup-review-close').addEventListener('click', closeReview);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeReview(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeReview(); });
  $('dup-review-move').addEventListener('click', () => removeTicked('move'));
  $('dup-review-delete').addEventListener('click', () => removeTicked('delete'));

  $('dup-clear').addEventListener('click', () => clearLog(log));
  stopBtn.addEventListener('click', () => { if (currentPid) window.api.stopScript(currentPid); });

  runBtn.addEventListener('click', async () => {
    const folder = $('dup-dir').value.trim();
    const action = $('dup-action').value;
    const subfolders = $('dup-subfolders').checked;
    if (!folder) { appendLog(log, '⚠ Please choose a folder.', 'error'); return; }
    const pathErr = action !== 'list' && isProtectedPath(folder);
    if (pathErr) { appendLog(log, `⚠ ${pathErr}`, 'error'); return; }
    if (action === 'delete' && !await nyxConfirm({
      title: 'Delete duplicates?',
      message: `Duplicate photos and videos in "${folder}"${subfolders ? ' and its subfolders' : ''} will be permanently deleted. One copy of each is kept. To see the matches first, choose "Only list them".`,
      confirmText: 'Delete Duplicates',
      danger: true
    })) return;

    groups = [];
    scanned = folder;
    reviewBtn.classList.add('hidden');
    // outputDir turns on the app's protected-folder check, which only matters when files get changed
    start({ folder, action, subfolders, keepFirst: $('dup-keep-first').checked, outputDir: action === 'list' ? '' : folder }, '▶ Looking for duplicates...');
  });

  if (window.api && window.api.onDuplicatesOutput) {
    window.api.onDuplicatesOutput((data) => {
      if (data.type === 'pid') {
        if (!currentPid) incRunning('Duplicate Finder');
        currentPid = data.pid;
        running(true);
        return;
      }
      if (data.type === 'groups') {
        groups = data.groups;
        reviewBtn.textContent = `Review ${groups.length} Match${groups.length === 1 ? '' : 'es'}`;
        reviewBtn.classList.toggle('hidden', !groups.length || !scanned);
        return;
      }
      handleOutput(log, data, () => {
        running(false);
        if (currentPid) decRunning('Duplicate Finder');
        currentPid = null;
      });
    });
  }
})();
