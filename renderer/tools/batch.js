/* ── 3. Batch Downloader ──────────────────────────────────── */
(function () {
  const log        = document.getElementById('batch-log');
  const runBtn     = document.getElementById('batch-run');
  const updateQueueBtn = document.getElementById('batch-update-queue');
  const pauseBtn   = document.getElementById('batch-pause');
  const stopBtn     = document.getElementById('batch-stop');
  const skipRestBtn = document.getElementById('batch-skip-rest');
  const textarea   = document.getElementById('batch-urls');
  const counter    = document.getElementById('batch-counter');
  const progressWrap = document.getElementById('batch-progress-wrap');
  const progressBar  = document.getElementById('batch-progress-bar');
  const progressLbl  = document.getElementById('batch-progress-label');
  let currentPid = null;
  let stopPending = false; // Stop pressed before the pid arrived: stop this tool's process once it does (never stopScript() with no pid — that kills every tool's jobs).
  let isPaused   = false;
  let isResting  = false;
  let skipNextRest = false;
  let countdownTimer = null;
  let completedCount = 0;
  let batchTotal = 1;
  let lastProgressText = '0 / 0';
  let activeUrls = [];
  
  const pauseIconHTML  = pauseBtn.innerHTML;
  const resumeIconHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><polygon points="5 3 19 12 5 21 5 3" fill="currentColor"/></svg> Resume`;

  let batchUrlStatuses = [];
  const statusBtn = document.getElementById('batch-status-btn');
  const statusModal = document.getElementById('batch-status-modal');
  const statusList = document.getElementById('batch-status-list');
  const statusClose = document.getElementById('batch-status-close');

  const retryBtn = document.getElementById('batch-retry-failed');
  retryBtn?.addEventListener('click', () => {
    const failed = batchUrlStatuses.filter((s) => s.status === 'failed').map((s) => s.url);
    if (!failed.length) return;
    statusModal.style.display = 'none';
    if (currentPid) {
      // still running: forget the failure so the queue update sends them again
      batchUrlStatuses = batchUrlStatuses.filter((s) => s.status !== 'failed');
      completedCount -= failed.length;
      const have = new Set(getUrls());
      const missing = failed.filter((u) => !have.has(u));
      if (missing.length) textarea.value = [textarea.value.trimEnd(), ...missing].join('\n');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      syncBatchQueue();
    } else {
      textarea.value = failed.join('\n');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      runBtn.click();
    }
  });

  function renderBatchStatusModal() {
    if (statusModal.style.display === 'none') return;
    statusList.innerHTML = '';
    retryBtn?.classList.toggle('hidden', !batchUrlStatuses.some((s) => s.status === 'failed'));
    
    if (batchUrlStatuses.length === 0) {
      statusList.innerHTML = '<div style="padding: 12px; text-align: center; color: var(--text-muted); font-size: 13px;">No URLs in current batch.</div>';
      return;
    }

    batchUrlStatuses.forEach((item) => {
      const el = document.createElement('div');
      el.style.display = 'flex';
      el.style.alignItems = 'center';
      el.style.padding = '8px 12px';
      el.style.background = 'var(--bg-elevated)';
      el.style.border = '1px solid var(--border)';
      el.style.borderRadius = '6px';
      
      let badgeHtml = '';
      if (item.status === 'pending') {
        badgeHtml = `<span style="display: inline-block; padding: 2px 6px; font-size: 11px; font-weight: 600; border-radius: 4px; background: var(--bg-input); color: var(--text-muted); margin-right: 12px; min-width: 80px; text-align: center;">PENDING</span>`;
      } else if (item.status === 'downloading') {
        badgeHtml = `<span style="display: inline-block; padding: 2px 6px; font-size: 11px; font-weight: 600; border-radius: 4px; background: var(--terminal-info); color: var(--bg-body); margin-right: 12px; min-width: 80px; text-align: center;">DOWNLOADING</span>`;
      } else if (item.status === 'done') {
        badgeHtml = `<span style="display: inline-block; padding: 2px 6px; font-size: 11px; font-weight: 600; border-radius: 4px; background: var(--terminal-success); color: var(--bg-body); margin-right: 12px; min-width: 80px; text-align: center;">DONE</span>`;
      } else if (item.status === 'failed') {
        badgeHtml = `<span style="display: inline-block; padding: 2px 6px; font-size: 11px; font-weight: 600; border-radius: 4px; background: var(--terminal-error); color: var(--bg-body); margin-right: 12px; min-width: 80px; text-align: center;">FAILED</span>`;
      }
      
      el.innerHTML = `
        ${badgeHtml}
        <span style="font-family: var(--font-mono); font-size: 12px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"></span>
      `;
      // the link is someone else's text: never parse it as HTML
      el.lastElementChild.textContent = el.lastElementChild.title = item.url;
      statusList.appendChild(el);
    });
  }

  if (statusBtn) {
    statusBtn.addEventListener('click', () => {
      statusModal.style.display = 'flex';
      renderBatchStatusModal();
    });
  }
  if (statusClose) {
    statusClose.addEventListener('click', () => {
      statusModal.style.display = 'none';
    });
  }
  if (statusModal) {
    statusModal.addEventListener('click', (e) => {
      if (e.target === statusModal) statusModal.style.display = 'none';
    });
  }

  let currentRestSeconds = 0;
  function startRestCountdown(seconds) {
    clearInterval(countdownTimer);
    let rem = seconds;
    currentRestSeconds = seconds;
    const tick = () => {
      currentRestSeconds = rem;
      const m = Math.floor(rem / 60);
      const s = rem % 60;
      progressLbl.textContent = `Resting… ${m}:${s.toString().padStart(2, '0')} (${lastProgressText})`;
      if (rem <= 0) clearInterval(countdownTimer);
      rem--;
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
  }
  function stopRestCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = null;
    currentRestSeconds = 0;
    isResting = false;
    updateSkipRestBtn();
    progressLbl.textContent = lastProgressText;
  }

  function updateSkipRestBtn() {
    if (!skipRestBtn) return;
    if (isResting) {
      skipRestBtn.textContent = 'Skip current rest';
    } else {
      skipRestBtn.textContent = 'Skip next rest';
    }
  }

  // Live toggle: send rest state changes to backend mid-download
  document.getElementById('batch-rest').addEventListener('change', function () {
    if (!currentPid) return; // only when batch is running
    const outputDir = document.getElementById('batch-output').value.trim();
    if (!outputDir || !window.api.setBatchRest) return;
    const isRestActive = (!this.disabled && getSetting('show-batch-rest') && this.checked);
    if (isRestActive) {
      const customVal = this.dataset.customVal;
      const val = customVal !== undefined ? customVal : 5;
      window.api.setBatchRest({ outputDir, val });
    } else {
      window.api.setBatchRest({ outputDir, val: 0 });
    }
  });

  // URLs still to download (the current one included) — used when saving a paused batch.
  window.getBatchRemainingUrls = () => batchUrlStatuses.filter(s => s.status === 'pending' || s.status === 'downloading').map(s => s.url);

  function getPendingQueueDifference() {
    const currentUrls = getUrls();
    const activePending = batchUrlStatuses.filter(s => s.status === 'pending').map(s => s.url);
    const targetPending = currentUrls.filter(u => !batchUrlStatuses.some(s => s.url === u && (s.status === 'done' || s.status === 'downloading' || s.status === 'failed')));
    const isIdentical = targetPending.length === activePending.length && targetPending.every((u, i) => u === activePending[i]);
    return { currentUrls, activePending, targetPending, isIdentical };
  }

  function updateQueueButtonVisibility() {
    if (!updateQueueBtn) return;
    if (!currentPid) {
      updateQueueBtn.classList.add('hidden');
      return;
    }
    const { isIdentical } = getPendingQueueDifference();
    if (!isIdentical) {
      updateQueueBtn.classList.remove('hidden');
    } else {
      updateQueueBtn.classList.add('hidden');
    }
  }

  // Live URL counter
  textarea.addEventListener('input', () => {
    const urls = getUrls();
    counter.textContent = urls.length + (urls.length === 1 ? ' URL' : ' URLs');
    updateQueueButtonVisibility();
    scrollToCursor(textarea);
  });

  function syncBatchQueue() {
    if (!currentPid) return;
    const outputDir = document.getElementById('batch-output').value.trim();
    if (!outputDir) {
      appendLog(log, '⚠ Output directory is not set.', 'error');
      return;
    }

    const { activePending, targetPending, isIdentical } = getPendingQueueDifference();
    if (isIdentical) {
      updateQueueButtonVisibility();
      return;
    }

    // Send updated pending list to backend
    if (window.api && window.api.updateBatchQueue) {
      window.api.updateBatchQueue({ outputDir, remainingUrls: targetPending });
    }

    // Rebuild batchUrlStatuses: keep done, downloading, failed items, replace pending items
    const nonPending = batchUrlStatuses.filter(s => s.status !== 'pending');
    const newStatuses = targetPending.map(u => ({ url: u, status: 'pending' }));
    batchUrlStatuses = [...nonPending, ...newStatuses];

    // Compute added / removed counts
    const addedCount = targetPending.filter(u => !activePending.includes(u)).length;
    const removedCount = activePending.filter(u => !targetPending.includes(u)).length;

    // Update batchTotal: finished + downloading + remaining pending
    const finishedCount = batchUrlStatuses.filter(s => s.status === 'done' || s.status === 'failed').length;
    const downloadingCount = batchUrlStatuses.filter(s => s.status === 'downloading').length;
    batchTotal = finishedCount + downloadingCount + targetPending.length;
    lastProgressText = `${completedCount} / ${batchTotal}`;

    if (progressBar && progressLbl) {
      progressBar.style.width = (completedCount / batchTotal * 100) + '%';
      progressLbl.textContent = lastProgressText;
    }
    if (statusModal && statusModal.style.display !== 'none') {
      renderBatchStatusModal();
    }

    updateQueueButtonVisibility();

    const changes = [];
    if (addedCount > 0) changes.push(`${addedCount} added`);
    if (removedCount > 0) changes.push(`${removedCount} removed`);
    if (changes.length === 0) changes.push('reordered');
    appendLog(log, `✔ Queue updated: ${changes.join(', ')}. (${targetPending.length} pending, total: ${batchTotal})`, 'success');
  }

  if (updateQueueBtn) {
    updateQueueBtn.addEventListener('click', syncBatchQueue);
  }

  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (currentPid) {
        syncBatchQueue();
      } else {
        runBtn.click();
      }
    }
  });

  function scrollToCursor(ta) {
    if (!ta) return;
    requestAnimationFrame(() => {
      const lastNewline = ta.value.lastIndexOf('\n');
      if (ta.selectionStart >= lastNewline || ta.selectionStart >= ta.value.length - 1) {
        ta.scrollTop = ta.scrollHeight;
      } else {
        const lines = ta.value.substring(0, ta.selectionStart).split('\n');
        const lineIndex = lines.length - 1;
        const totalLines = ta.value.split('\n').length;
        const lineHeight = ta.scrollHeight / Math.max(totalLines, 1);
        const cursorY = lineIndex * lineHeight;
        if (cursorY >= ta.scrollTop + ta.clientHeight - lineHeight * 2) {
          ta.scrollTop = Math.min(ta.scrollHeight, cursorY - ta.clientHeight + lineHeight * 3);
        } else if (cursorY < ta.scrollTop) {
          ta.scrollTop = Math.max(0, cursorY - lineHeight);
        }
      }
    });
  }

  // Auto-newline on paste so each pasted URL lands on its own line
  textarea.addEventListener('paste', (e) => {
    e.preventDefault();
    const pasted = (e.clipboardData || window.clipboardData).getData('text');
    const start  = textarea.selectionStart;
    const end    = textarea.selectionEnd;
    const before = textarea.value.substring(0, start);
    const after  = textarea.value.substring(end);
    const insert = pasted.endsWith('\n') ? pasted : pasted + '\n';
    textarea.value = before + insert + after;
    const newPos = start + insert.length;
    textarea.selectionStart = newPos;
    textarea.selectionEnd   = newPos;
    textarea.dispatchEvent(new Event('input'));
    scrollToCursor(textarea);
  });

  function getUrls() {
    return textarea.value.split('\n').map(l => l.trim()).filter(l => l.length > 0 && l.startsWith('http'));
  }

  document.getElementById('batch-clear').addEventListener('click', () => clearLog(log));

  stopBtn.addEventListener('click', () => {
    stopBtn.disabled = true;
    isPaused = false;
    pauseBtn.innerHTML = pauseIconHTML;
    pauseBtn.classList.remove('paused');
    appendLog(log, '⏹ Stopping batch download...', 'warning');
    if (currentPid) window.api.stopScript(currentPid);
    else stopPending = true;
  });

  pauseBtn.addEventListener('click', () => {
    if (!currentPid) return;
    if (!isPaused) {
      isPaused = true;
      window.api.pauseScript(currentPid);
      pauseBtn.innerHTML = resumeIconHTML;
      pauseBtn.classList.add('paused');
      appendLog(log, '⏸ Paused.', 'info');
      if (isResting && countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
        progressLbl.textContent = `Resting (Paused)… (${lastProgressText})`;
      }
    } else {
      isPaused = false;
      window.api.resumeScript(currentPid);
      pauseBtn.innerHTML = pauseIconHTML;
      pauseBtn.classList.remove('paused');
      appendLog(log, '▶ Resumed.', 'info');
      if (isResting && currentRestSeconds > 0) {
        startRestCountdown(currentRestSeconds);
      }
    }
  });

  runBtn.addEventListener('click', () => {
    const urls        = getUrls();
    const outputDir   = document.getElementById('batch-output').value.trim();
    const formatEl    = document.getElementById('batch-format');
    const format      = (!formatEl || formatEl.disabled || !getSetting('show-batch-format')) ? 'bestvideo*+bestaudio/best' : (formatEl.value || 'bestvideo*+bestaudio/best');
    const restEl      = document.getElementById('batch-rest');
    let rest          = (!restEl || restEl.disabled || !getSetting('show-batch-rest')) ? false : restEl.checked;
    const customRest  = restEl?.dataset.customVal;
    if (rest) {
      rest = customRest !== undefined ? customRest : 5;
    }
    const skipLiveEl  = document.getElementById('batch-skip-live');
    const skipLive    = (!skipLiveEl || skipLiveEl.disabled || !getSetting('show-batch-skip-live')) ? false : skipLiveEl.checked;
    const cookiesPath = (document.getElementById('batch-use-cookies').checked ? document.getElementById('batch-cookies').value.trim() : '');
    const container   = document.getElementById('batch-container').value;
    
    const dlSubs      = document.getElementById('batch-dl-subs').checked;
    const embedSubs   = document.getElementById('batch-embed-subs').checked;
    const dlChat      = document.getElementById('batch-dl-chat').checked;
    const dlComments  = document.getElementById('batch-dl-comments')?.checked || false;
    const dlDesc      = document.getElementById('batch-dl-desc')?.checked || false;
    const dlTitle     = document.getElementById('batch-dl-title')?.checked || false;
    const dlThumb     = document.getElementById('batch-dl-thumb').checked;
    const embedThumb  = document.getElementById('batch-embed-thumb').checked;
    const skipDownload= document.getElementById('batch-skip-download').checked;
    const autoRepair  = document.getElementById('batch-auto-repair').checked;
    const twitchSubOnly = document.getElementById('batch-twitch-sub-only')?.checked ?? true;
    const autoYpdl    = getSetting('dep-auto-ypdl');

    if (urls.length === 0) { appendLog(log, '⚠ Please enter at least one valid URL.', 'error'); return; }
    if (!outputDir)        { appendLog(log, '⚠ Please choose an output directory.', 'error'); return; }
    const batchPathErr = isProtectedPath(outputDir);
    if (batchPathErr)      { appendLog(log, '⚠ ' + batchPathErr, 'error'); return; }

    const startBatchRun = (urlsToRun) => {
      const batchUrlsEl = document.getElementById('batch-urls');
      if (batchUrlsEl && urlsToRun.some((u, i) => u !== urls[i])) {
        batchUrlsEl.value = urlsToRun.join('\n');
      }

      clearLog(log);
      appendLog(log, `▶ Starting batch download of ${urlsToRun.length} URL(s)...`, 'info');
      appendLog(log, `  Format: ${format}`, 'cmd');
      appendLog(log, `  Container: ${container}`, 'cmd');
      appendLog(log, `  Rest between downloads: ${rest === false ? 'No' : `Yes (~${customRest !== undefined ? customRest : 5} min)`}`, 'cmd');
      appendLog(log, `  Skip live streams: ${skipLive ? 'Yes' : 'No'}`, 'cmd');
      appendLog(log, `  Output: ${outputDir}`, 'cmd');
      if (cookiesPath) appendLog(log, `  Cookies: ${cookiesPath}`, 'cmd');
      const hasFragments = urlsToRun.some(u => window.NyxFragmentRescue?.isFragmentUrl(u));
      if (hasFragments && window.NyxFragmentRescue?.FRAGMENT_NOTICE_TEXT) {
        appendLog(log, window.NyxFragmentRescue.FRAGMENT_NOTICE_TEXT, 'info');
      }
      appendLog(log, '', 'stdout');
      markBodyStart(log);

      completedCount = 0;
      batchTotal = urlsToRun.length;
      activeUrls = [...urlsToRun];
      lastProgressText = `0 / ${urlsToRun.length}`;
      progressWrap.classList.remove('hidden');
      progressBar.style.width = '0%';
      progressLbl.textContent = lastProgressText;
      
      batchUrlStatuses = urlsToRun.map(u => ({ url: u, status: 'pending' }));
      if (statusModal.style.display !== 'none') renderBatchStatusModal();

      currentPid = null; stopPending = false;
      isPaused   = false;
      pauseBtn.innerHTML = pauseIconHTML;
      pauseBtn.classList.remove('paused');

      runBtn.classList.add('hidden');
      updateQueueButtonVisibility();
      pauseBtn.classList.remove('hidden');
      stopBtn.classList.remove('hidden');
      stopBtn.disabled = false;
      skipRestBtn.classList.remove('hidden');
      isResting = false;
      skipNextRest = false;
      updateSkipRestBtn();

      try {
        const extraArgs = getBatchExtraArgs();
        const bgutilUrl = getBgutilUrl();
        const useDeno   = getSetting('dep-use-deno') ? 'y' : 'n';
        window.api.runBatch({ 
          urls: urlsToRun, outputDir, format, rest, skipLive, cookiesPath, 
          extraArgs, container, bgutilUrl, useDeno,
          concurrent: window.concurrentPinned?.('batch-opt:') ? null : (parseConcurrent(document.getElementById('batch-concurrent')?.value) || null),
          dlSubs, embedSubs, dlChat, dlComments, dlDesc, dlTitle, dlThumb, embedThumb, skipDownload, autoRepair, twitchSubOnly,
          resumeSaved: window._takeResumeFlag ? window._takeResumeFlag() : false
        });
      } catch (e) {
        appendLog(log, '⚠ Internal error: ' + e.message, 'error');
      }
    };

    if (window.NyxFragmentRescue) {
      window.NyxFragmentRescue.handleBatchFragmentCheck({
        urls,
        cookiesPath,
        onProceed: (resolvedUrls) => {
          startBatchRun(resolvedUrls);
        }
      });
      return;
    }

    startBatchRun(urls);
  });

  // Skip rest button
  skipRestBtn.addEventListener('click', () => {
    const outputDir = document.getElementById('batch-output').value.trim();
    if (isResting) {
      if (outputDir && window.api.skipBatchRest) window.api.skipBatchRest({ outputDir });
    } else {
      skipNextRest = !skipNextRest;
      skipRestBtn.textContent = skipNextRest ? 'Skip next rest ✓' : 'Skip next rest';
    }
  });

  if (window.api && window.api.onBatchOutput) {
    let _progressPending = false;
    log._batchStats = null;

    window.api.onBatchOutput((data) => {
      if (data.type === 'pid') {
        if (!currentPid) incRunning('Batch Downloader');
        currentPid = data.pid;
        if (stopPending) { stopPending = false; window.api.stopScript(data.pid); }
        runBtn.classList.add('hidden');
        updateQueueButtonVisibility();
        pauseBtn.classList.remove('hidden');
        stopBtn.classList.remove('hidden');
        skipRestBtn.classList.remove('hidden');
        if (isPaused) {
          pauseBtn.innerHTML = resumeIconHTML;
          pauseBtn.classList.add('paused');
        }
        return;
      }
      if (data.type === 'rest-paused') {
        if (countdownTimer) {
          clearInterval(countdownTimer);
          countdownTimer = null;
        }
        if (data.remainingMs !== undefined) {
          currentRestSeconds = Math.round(data.remainingMs / 1000);
        }
        progressLbl.textContent = `Resting (Paused)… (${lastProgressText})`;
        return;
      }
      if (data.type === 'rest-resumed') {
        if (data.remainingMs !== undefined) {
          startRestCountdown(Math.round(data.remainingMs / 1000));
        } else if (currentRestSeconds > 0) {
          startRestCountdown(currentRestSeconds);
        }
        return;
      }
      if (data.type === 'rest-start') {
        isResting = true;
        updateSkipRestBtn();
        if (skipNextRest) {
          skipNextRest = false;
          const outputDir = document.getElementById('batch-output').value.trim();
          if (outputDir && window.api.skipBatchRest) window.api.skipBatchRest({ outputDir });
        } else if (isPaused) {
          currentRestSeconds = Math.round(data.minutes * 60);
          progressLbl.textContent = `Resting (Paused)… (${lastProgressText})`;
        } else {
          startRestCountdown(Math.round(data.minutes * 60));
        }
        return;
      }
      if (data.type === 'rest-end') {
        stopRestCountdown();
        return;
      }
      if (data.type === 'stderr' || data.type === 'stdout') {
        let statusChanged = false;
        data.text.split('\n').forEach(line => {
          const m = line.match(/^\[(\d+)\/(\d+)\]\s+Processing:\s*(.*)/);
          if (m) {
            stopRestCountdown();
            const currentItemIndex = parseInt(m[1], 10) - 1;
            batchTotal     = parseInt(m[2], 10);
            const currentUrl = m[3] ? m[3].trim() : '';
            
            if (batchUrlStatuses) {
              while (batchUrlStatuses.length <= currentItemIndex) {
                batchUrlStatuses.push({ url: currentUrl || 'URL', status: 'pending' });
              }
              batchUrlStatuses[currentItemIndex].status = 'downloading';
              if (currentUrl) {
                batchUrlStatuses[currentItemIndex].url = currentUrl;
                if (window.NyxFragmentRescue?.isFragmentUrl(currentUrl)) {
                  appendLog(log, window.NyxFragmentRescue.FRAGMENT_NOTICE_TEXT, 'info');
                }
              }
              statusChanged = true;
            }
          }

          const finishMatch = line.match(/^\[Batch\]\s+(Finished processing|Download failed):\s*(.*)/i);
          if (finishMatch) {
            const action = finishMatch[1].toLowerCase();
            const targetUrl = finishMatch[2].trim();
            const isFailed = action.includes('failed');

            if (batchUrlStatuses) {
              const matchedItem = targetUrl ? batchUrlStatuses.find(item => item.url === targetUrl && item.status === 'downloading') : null;
              if (matchedItem) {
                matchedItem.status = isFailed ? 'failed' : 'done';
              } else {
                const downloadingItem = batchUrlStatuses.find(item => item.status === 'downloading');
                if (downloadingItem) {
                  downloadingItem.status = isFailed ? 'failed' : 'done';
                }
              }
            }

            completedCount = Math.min(completedCount + 1, batchTotal);
            lastProgressText = `${completedCount} / ${batchTotal}`;
            statusChanged = true;
          }

          const restMatch = line.match(/Waiting\s+([\d.]+)\s+minutes?\s+before next download/i);
          if (restMatch && !isResting) {
            isResting = true;
            updateSkipRestBtn();
            startRestCountdown(Math.round(parseFloat(restMatch[1]) * 60));
          }
          if (/Rest skipped|Rest disabled/i.test(line)) {
            stopRestCountdown();
          }
        });
        
        if (statusChanged) renderBatchStatusModal();
        
        if (!_progressPending) {
          _progressPending = true;
          requestAnimationFrame(() => {
            _progressPending = false;
            if (progressBar && progressLbl) {
              progressBar.style.width = (completedCount / batchTotal * 100) + '%';
              progressLbl.textContent = lastProgressText;
            }
          });
        }
      }
      handleOutput(log, data, (code) => {
        stopRestCountdown();
        if (code === 0 && progressBar && progressLbl) {
          progressBar.style.width = '100%';
          if (completedCount < batchTotal) {
            completedCount = batchTotal;
          }
          lastProgressText = `${batchTotal} / ${batchTotal}`;
          progressLbl.textContent = lastProgressText;
          if (batchUrlStatuses) {
            batchUrlStatuses.forEach(item => {
              if (item.status === 'pending' || item.status === 'downloading') {
                item.status = 'done';
              }
            });
            renderBatchStatusModal();
          }
        }
        runBtn.classList.remove('hidden');
        if (updateQueueBtn) updateQueueBtn.classList.add('hidden');
        pauseBtn.classList.add('hidden');
        stopBtn.classList.add('hidden');
        stopBtn.disabled = false;
        skipRestBtn.classList.add('hidden');
        pauseBtn.innerHTML = pauseIconHTML;
        pauseBtn.classList.remove('paused');
        isPaused = false;
        isResting = false;
        currentPid = null; stopPending = false;
        skipNextRest = false;
        decRunning('Batch Downloader');
      });
    });
  }
})();
