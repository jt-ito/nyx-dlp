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

    clearLog(log);
    appendLog(log, '▶ Looking for duplicates...', 'info');
    appendLog(log, `  Folder: ${folder}${subfolders ? ' (and subfolders)' : ''}`, 'cmd');
    appendLog(log, '', 'stdout');
    markBodyStart(log);
    currentPid = null;
    running(true);
    // outputDir turns on the app's protected-folder check, which only matters when files get changed
    window.api.runDuplicates({ folder, action, subfolders, keepFirst: $('dup-keep-first').checked, outputDir: action === 'list' ? '' : folder });
  });

  if (window.api && window.api.onDuplicatesOutput) {
    window.api.onDuplicatesOutput((data) => {
      if (data.type === 'pid') {
        if (!currentPid) incRunning('Duplicate Finder');
        currentPid = data.pid;
        running(true);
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
