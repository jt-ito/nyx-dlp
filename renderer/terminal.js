/* ── Terminal helpers ─────────────────────────────────────── */

// A log element is visible only while its nearest panel (a main nav tab, or a
// per-job view such as an IA upload job tab) is the active one, AND — for a
// nested per-job view — the main tab it lives inside is also active. Hidden
// logs keep buffering into _pendingLines instead of touching the DOM (see
// triggerRaf), which is what keeps concurrent background jobs cheap.
function isLogPanelVisible(logEl) {
  const panel = logEl.closest('.tab-panel, .ia-job-view');
  if (panel && !panel.classList.contains('active')) return false;
  const topPanel = logEl.closest('.tab-panel');
  if (topPanel && topPanel !== panel && !topPanel.classList.contains('active')) return false;
  return true;
}

// Flush + auto-scroll a log that just became visible (tab switch, job-tab switch).
function activateLogView(logEl) {
  if (!logEl) return;
  if (logEl._hasUnflushed || (logEl._pendingLines?.length ?? 0) > 0) {
    logEl._hasUnflushed = false;
    flushPendingLogsSync(logEl);
    if (logEl._autoFollow !== false) {
      const scrollEl = logEl._scrollEl || logEl;
      scrollEl.scrollTop = scrollEl.scrollHeight;
      logEl._lastScrollTop = scrollEl.scrollTop;
    }
  }
  logEl._updateScrollBtn?.();
}

function classifyLine(text, streamType, logEl) {
  const t = text.trimStart();
  if (t.includes('This live event will begin in')) {
    if (logEl) logEl._hasLiveEventIgnore = true;
    return 'info';
  }
  if (/Did not get any data blocks/i.test(t) || /fragment not found;\s*Skipping fragment/i.test(t)) {
    return 'info';
  }
  if (/^\[debug\]/i.test(t))                    return 'debug';
  if (t.startsWith('✔ [Duplicates]'))           return 'success'; // stays visible when the log folds: a file was removed or moved
  if (/^warning:/i.test(t) || /^⚠/i.test(t) || /keepalive request failed/i.test(t) || /retrying with new connection/i.test(t) || /will reconnect/i.test(t) || /Got error:\s*HTTP Error/i.test(t)) return 'warning';
  if (/^error:/i.test(t) || /^✖/i.test(t) || /^❌/i.test(t)) return 'error';
  if (/has already been downloaded/i.test(t))    return 'info';
  if (/\berror\b.*:/i.test(t) && streamType === 'stderr') {
    if (/Did not get any data blocks/i.test(t)) return 'info';
    return 'error';
  }
  
  if (logEl && logEl._hasLiveEventIgnore) return streamType; // Suppress tracebacks if ignored

  // Python traceback lines: '  File "...", line N, in ...' and '~~~~^^^' indicator lines
  if (/^\s+File ".*", line \d+/.test(text))      return 'error';
  if (/^\s*[~^]+\s*$/.test(text))                return 'error';
  if (streamType === 'stdout' && /:\s*$/.test(t)) return 'input';
  return streamType; // 'stdout' or 'stderr'
}

// ── Line buffer for batched DOM appends ────────────────────
// Instead of one appendChild per line, we collect lines into a buffer and
// flush them all at once via a DocumentFragment on the next RAF tick.
// This dramatically reduces layout thrashing when hundreds of lines arrive
// per second (e.g. during a large batch download).
// Files that are not the media itself: finishing one of these must never count as the download succeeding.
const NON_MEDIA_FILE_RE = /\.(vtt|srt|ass|lrc|sub|sbv|ttml|xml|json|description|webp|jpg|jpeg|png|gif|thumb)\b/i;

function appendLog(logEl, text, cls) {
  // yt-dlp can print its ERROR on the same line as a progress update ("... ETA 00:19ERROR: ..."), which the
  // progress handling then swallowed. Show them as two lines.
  const glued = /^([\s\S]*?\[download\][^\r\n]*?(?:ETA\s+\d[\d:]*|\sat\s+[\d.]+\S*\/s))\s*((?:ERROR|WARNING):[\s\S]*)$/.exec(text);
  if (glued) {
    appendLog(logEl, glued[1], cls);
    appendLog(logEl, glued[2], cls);
    return;
  }
  let t = text.trimStart();
  if (/^Traceback \(most recent call last\)/i.test(t) || /^\s+File ".*\.py"/.test(text)) {
    if (!logEl._hasLiveEventIgnore) logEl._hasError = true;
  }
  
  const isIaProgressLine = /^\s*(?:\[\d+:\d+:\d+\]\s*)?(?:uploading|downloading)\s+.*:\s*\d+(?:\.\d+)?%/i.test(text);
  if (getSetting('console-timestamps') &&
      !/^\s*(?:\[\d+:\d+:\d+\])/.test(text) &&
      !/^\s*(?:\d+:\s*)?\[download\]\s+(?:\d+(?:\.\d+)?%|\d+(?:\.\d+)?(?:KiB|MiB|GiB|TiB|B))/i.test(text) &&
      !/frame=\s*\d+/i.test(text) &&
      !isIaProgressLine
  ) {
    const now = new Date();
    const timeStr = `[${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}] `;
    text = timeStr + text;
  }
  
  const lastCrIdx = text.lastIndexOf('\r');
  if (lastCrIdx !== -1) {
      text = text.substring(lastCrIdx + 1);
  }

  // --- STATE MACHINE LOGIC ---
  if (!logEl._pendingLines) logEl._pendingLines = [];
  logEl._lastRenderedLine = null;

  const unpinProgress = (threadId) => {
    if (logEl._liveProgresses && logEl._liveProgresses.has(threadId)) {
      const prog = logEl._liveProgresses.get(threadId);
      logEl._liveProgresses.delete(threadId);
      if (prog && prog.text) {
        logEl._pendingLines.push({ text: prog.text, cls: 'stdout', count: 1 });
      }
    }
  };

  const unpinAllProgress = () => {
    if (logEl._liveProgresses && logEl._liveProgresses.size > 0) {
      for (const [id, prog] of logEl._liveProgresses.entries()) {
        if (prog && prog.text) {
          logEl._pendingLines.push({ text: prog.text, cls: 'stdout', count: 1 });
        }
      }
      logEl._liveProgresses.clear();
    }
  };

  const isStatus = text.includes('⏸ Paused') || text.includes('▶ Resumed') || text.includes('✔ Process finished') || text.includes('✖ Process exited');

  // Unpin progress when transitioning to post-processing, embedding metadata/thumbnails/subtitles, smart-cut, completion, error, or retry
  const isPostDownload = text.includes('▶ [Post-Process]') ||
    text.includes('✔ [Post-Process]') ||
    text.includes('▶ [Smart-Cut]') ||
    text.includes('✔ Completed') ||
    text.includes('[Metadata]') ||
    text.includes('[EmbedSubtitle]') ||
    text.includes('[EmbedThumbnail]') ||
    text.includes('[Merger]') ||
    text.includes('[Fixup') ||
    text.includes('Upload failed') ||
    text.includes('--- Upload Attempt') ||
    text.includes('--- Attempt') ||
    cls === 'error' ||
    isStatus;

  if (isPostDownload) {
    unpinAllProgress();
  }

  // 1. Check for Destination line (Start of a new file)
  const destMatch = text.match(/^\s*(?:\[\d+:\d+:\d+\]\s*)?(?:(\d+):\s*)?\[(?:download|ExtractAudio)\]\s+Destination:\s+(.+)/i);
  if (destMatch) {
      if (!logEl._liveProgresses) logEl._liveProgresses = new Map();
      if (!logEl._threadDestinations) logEl._threadDestinations = new Map();
      if (!logEl._destinationList) logEl._destinationList = [];
      const tId = destMatch[1];
      let fileName = destMatch[2].trim().replace(/\\/g, '/').split('/').pop();
      if (tId) {
        logEl._threadDestinations.set(tId, fileName);
      } else {
        logEl._destinationList.push(fileName);
        logEl._threadDestinations.set('main', fileName);
      }
      // A new file is starting, so its progress must show even if the previous file just hit 100%.
      logEl._downloadCompleted = false;
      logEl._pendingLines.push({ text, cls, count: 1 });
      if (!logEl._rafPending) triggerRaf(logEl);
      return;
  }

  // 1b. Check for already downloaded line
  const alreadyMatch = text.match(/^\s*(?:\[\d+:\d+:\d+\]\s*)?(?:(\d+):\s*)?\[download\]\s+(.+?)\s+has already been downloaded/i);
  if (alreadyMatch) {
      if (!logEl._threadDestinations) logEl._threadDestinations = new Map();
      const tId = alreadyMatch[1] || 'main';
      let fileName = alreadyMatch[2].trim().replace(/\\/g, '/').split('/').pop();
      logEl._threadDestinations.set(tId, fileName);
  }

  // 2. Check for Progress line (yt-dlp, ffmpeg, or Internet Archive)
  const dlMatch = text.match(/^\s*(?:\[\d+:\d+:\d+\]\s*)?(?:(\d+):\s*)?\[download\]\s+(?:\d+(?:\.\d+)?%|\d+(?:\.\d+)?(?:KiB|MiB|GiB|TiB|B))/i);
  const isFfmpegProgress = /^\s*frame=\s*\d+/i.test(text) || /^\s*size=\s*\d+/i.test(text);
  const isIaProgress = /^\s*(?:\[\d+:\d+:\d+\]\s*)?(?:uploading|downloading|encoding)\s+(.*?):\s*(\d+(?:\.\d+)?%)/i.exec(text);
  
  if (dlMatch || isFfmpegProgress || isIaProgress) {
      const pctMatch = /(\d{1,3}(?:\.\d+)?)%/.exec(text);
      if (pctMatch && window._reportProgress) window._reportProgress(logEl.id, Math.min(100, parseFloat(pctMatch[1])));
      const iaFileName = isIaProgress ? isIaProgress[1].trim().replace(/\\/g, '/').split('/').pop() : null;
      if (logEl._downloadCompleted && (dlMatch || isIaProgress)) {
          if (isIaProgress && logEl._threadDestinations && logEl._threadDestinations.get('ia') !== iaFileName) {
              logEl._downloadCompleted = false;
          } else {
              return; // Ignore stray progress lines after 100%
          }
      }
      if (!logEl._liveProgresses) logEl._liveProgresses = new Map();
      if (!logEl._threadDestinations) logEl._threadDestinations = new Map();
      
      let threadId = 'ffmpeg';
      if (dlMatch) {
          threadId = (dlMatch[1] || 'main');
          if (dlMatch[1] && !logEl._threadDestinations.has(threadId) && logEl._destinationList && logEl._destinationList.length > 0) {
              const idx = parseInt(dlMatch[1], 10) - 1;
              if (idx >= 0 && idx < logEl._destinationList.length) {
                  logEl._threadDestinations.set(threadId, logEl._destinationList[idx]);
              }
          }
      } else if (isIaProgress) {
          threadId = 'ia';
          logEl._threadDestinations.set('ia', isIaProgress[1].trim().replace(/\\/g, '/').split('/').pop());
      }
      
      let isComplete = text.includes('100%') || text.includes('100.0%');
      if (isComplete && text.includes('ETA')) isComplete = false;
      const fragMatch = text.match(/frag\s+(\d+)\/(\d+)/i);
      if (isComplete && fragMatch && fragMatch[1] !== fragMatch[2]) isComplete = false;
      const iaMatch = text.match(/(\d+)\/(\d+)\s*\[/);
      if (isComplete && iaMatch && iaMatch[1] !== iaMatch[2]) isComplete = false;

      if (isComplete) {
          let cleanText = text.replace(/^\s*(?:\[\d+:\d+:\d+\]\s*)?(?:\d+:\s*)?\[(?:download|ExtractAudio)\]\s+(?:\[(.*?)\]\s+)?/, '').trim();
          if (isIaProgress) {
              cleanText = text.replace(/^\s*(?:\[\d+:\d+:\d+\]\s*)?(?:uploading|downloading)\s+.*:\s*/i, '').trim();
          }
          if (cleanText.startsWith('100%')) cleanText = cleanText.substring(4).trim();
          if (cleanText.startsWith('100.0%')) cleanText = cleanText.substring(6).trim();
          if (cleanText.startsWith('-')) cleanText = cleanText.substring(1).trim();
          
          let rawName = logEl._threadDestinations.get(threadId) || (threadId !== 'ffmpeg' && threadId !== 'ia' ? `thread ${threadId}` : '');
          let dispName = rawName;
          if (rawName) {
            const fmtMatch = rawName.match(/\.(f\d+|video|audio)\.[a-zA-Z0-9]+$/i);
            if (fmtMatch) {
              const isVideo = fmtMatch[1].toLowerCase().includes('video') || /f(?:299|137|136|135|134|133|160|248|247|244|243|242|278|399|398|397|396|395|394)/.test(fmtMatch[1]);
              const isAudio = fmtMatch[1].toLowerCase().includes('audio') || /f(?:140|251|250|249|139|141)/.test(fmtMatch[1]);
              const trackType = isVideo ? 'Video' : (isAudio ? 'Audio' : 'Track');
              dispName = `${trackType} (${fmtMatch[1]})`;
            }
          }
          let prefix = dispName ? `✔ Completed ${dispName} — 100% ` : `✔ Completed — 100% `;
          
          // The last fragment often lands instantly, so the final progress line shown was still
          // "frag 1999/2000" and yt-dlp's closing summary carries no count: finish it off here.
          const lastProg = logEl._liveProgresses.get(threadId);
          const lastFrag = lastProg && lastProg.text && lastProg.text.match(/frag\s+(\d+)\s*\/\s*(\d+)/i);
          if (lastFrag && !/frag\s/i.test(cleanText)) cleanText += ` (frag ${lastFrag[2]}/${lastFrag[2]})`;
          logEl._pendingLines.push({ text: prefix + cleanText, cls: 'success', count: 1 });
          logEl._liveProgresses.delete(threadId);
          logEl._downloadCompleted = true;
          if (!NON_MEDIA_FILE_RE.test(String(rawName || ''))) logEl._hasCompletedFile = true;   // a finished subtitle or thumbnail is not the video
      } else {
          let progressText = text;
          if (logEl.id === 'ls-log' && logEl._fragTracker) {
            const liveEdge = logEl._fragTracker.liveEdge || 0;
            progressText = progressText.replace(/\(frag\s+(\d+)(?:\/(?:\?|\d+|live))?\)/i, (match, curStr) => {
              const cur = parseInt(curStr, 10);
              if (liveEdge > 0) {
                const maxVal = Math.max(cur, liveEdge);
                return `(frag ${cur} / ${maxVal})`;
              }
              return `(frag ${cur} / live)`;
            });
          }
          logEl._liveProgresses.set(threadId, { text: progressText, cls: cls + ' line-progress' });
      }
      
      if (!logEl._rafPending) triggerRaf(logEl);
      return;
  }

  // Any non-progress line resets the completion flag
  logEl._downloadCompleted = false;

  // Deduplication for normal lines
  const pLen = logEl._pendingLines.length;
  if (pLen > 0) {
      const last = logEl._pendingLines[pLen - 1];
      if (last.text === text && last.cls === cls && text.trim() !== '') {
          last.count = (last.count || 1) + 1;
          if (!logEl._rafPending) triggerRaf(logEl);
          return;
      }
  } else if (logEl._lastRenderedLine) {
      const last = logEl._lastRenderedLine;
      if (last.text === text && last.cls === cls && text.trim() !== '') {
          last.count = (last.count || 1) + 1;
          if (last.badge) {
              last.badge.textContent = ` (${last.count})`;
          } else {
              const badge = document.createElement('span');
              badge.className = 'log-badge';
              badge.style.color = '#888';
              badge.style.marginLeft = '8px';
              badge.textContent = ` (${last.count})`;
              last.el.appendChild(badge);
              last.badge = badge;
          }
          if (!logEl._rafPending) triggerRaf(logEl);
          return;
      }
  }

  // Normal event line
  logEl._pendingLines.push({ text, cls, count: 1, isStatus });
  if (isStatus) {
      logEl._liveProgresses = new Map();
  }
  if (logEl._pendingLines.length > 15000) {
    logEl._pendingLines = logEl._pendingLines.slice(-10000);
  }
  if (!logEl._rafPending) triggerRaf(logEl);
}

function flushPendingLogsSync(logEl) {
    const lines = logEl._pendingLines || [];
    const frag = document.createDocumentFragment();
    const statusFrag = document.createDocumentFragment();
    
    if (lines.length > 0) {
        logEl._pendingLines = []; logEl._lastRenderedLine = null;
        logEl._lineCount = (logEl._lineCount || 0) + lines.length;

        for (const item of lines) {
          const div = document.createElement('div');
          div.className = 'line-' + item.cls;
          div.textContent = item.text;
          if (item.count > 1) {
              const badge = document.createElement('span');
              badge.className = 'log-badge';
              badge.style.color = '#888';
              badge.style.marginLeft = '8px';
              badge.textContent = ` (${item.count})`;
              div.appendChild(badge);
              item.badge = badge;
          }
          item.el = div;
          
          if (item.isStatus) {
              frag.appendChild(div);
              logEl._currentAutoCollapse = null;
          } else {
              const isAutoCollapse = (item.cls === 'debug' || item.cls === 'info') 
                  && !item.text.includes('▶')
                  && !item.text.includes('⏸')
                  && !item.text.includes('📁')
                  && !item.text.includes('⏹')
                  && !item.text.includes('✔')
                  && !item.text.includes('⚠')
                  && !item.text.includes('✖')
                  && !item.text.includes('ℹ')
                  && !item.text.includes('This was a single fragment')
                  && !item.text.includes('Starting')
                  && !item.text.includes('Resumed')
                  && !item.text.includes('Paused')
                  && !item.text.includes('Stopped');
              if (isAutoCollapse) {
                  if (!logEl._currentAutoCollapse) {
                      logEl._currentAutoCollapse = document.createElement('details');
                      logEl._currentAutoCollapse.className = 'auto-collapse-details';
                      const summary = document.createElement('summary');
                      summary.textContent = 'Info / Debug Logs';
                      logEl._currentAutoCollapse.appendChild(summary);
                      const content = document.createElement('div');
                      content.className = 'details-content';
                      logEl._currentAutoCollapse.appendChild(content);
                      
                      const footerBtn = document.createElement('div');
                      footerBtn.className = 'collapse-footer-btn';
                      footerBtn.textContent = '⮝ Collapse logs ⮝';
                      footerBtn.addEventListener('click', (e) => {
                          const details = e.target.closest('details');
                          if (details) {
                              details.open = false;
                              details.scrollIntoView({ behavior: 'smooth', block: 'center' });
                          }
                      });
                      logEl._currentAutoCollapse.appendChild(footerBtn);
                      
                      frag.appendChild(logEl._currentAutoCollapse);
                  }
                  logEl._currentAutoCollapse.querySelector('.details-content').appendChild(div);
              } else {
                  logEl._currentAutoCollapse = null;
                  frag.appendChild(div);
              }
              logEl._lastRenderedLine = item;
          }
        }
    }
    
    if (!logEl._progressContainer || logEl._progressContainer.parentNode !== logEl) {
        logEl._progressContainer = document.createElement('div');
        logEl._progressContainer.className = 'progress-container';
        logEl.appendChild(logEl._progressContainer);
    }
    if (!logEl._statusContainer || logEl._statusContainer.parentNode !== logEl) {
        logEl._statusContainer = document.createElement('div');
        logEl._statusContainer.className = 'status-container';
        logEl.appendChild(logEl._statusContainer);
    }

    if (frag.childNodes.length > 0) {
        if (logEl._progressContainer && logEl._progressContainer.parentNode === logEl) {
            logEl.insertBefore(frag, logEl._progressContainer);
        } else {
            logEl.appendChild(frag);
        }
    }
    if (statusFrag.childNodes.length > 0) {
        logEl._statusContainer.appendChild(statusFrag);
    }
    
    // Render the live progress slots
    if (logEl._liveProgresses && logEl._liveProgresses.size > 0) {
        // Remove any divs that are no longer active
        Array.from(logEl._progressContainer.children).forEach(child => {
            const id = child.getAttribute('data-thread-id');
            if (!logEl._liveProgresses.has(id)) logEl._progressContainer.removeChild(child);
        });
        
        for (const [id, prog] of logEl._liveProgresses.entries()) {
            let div = logEl._progressContainer.querySelector(`[data-thread-id="${id}"]`);
            if (!div) {
                div = document.createElement('div');
                div.setAttribute('data-thread-id', id);
                logEl._progressContainer.appendChild(div);
            }
            if (div.className !== prog.cls) div.className = prog.cls;
            if (div.textContent !== prog.text) div.textContent = prog.text;
        }
    } else {
        logEl._progressContainer.innerHTML = '';
    }

    if (logEl._lineCount > 5000) {
      let removed = 0;
      let curr = logEl.firstChild;
      while (curr && removed < 1000) {
        const next = curr.nextSibling;
        if (curr.nodeType !== 1 || (curr.classList && (
            curr.classList.contains('log-body-start') ||
            curr.classList.contains('log-detail') ||
            curr.classList.contains('log-expand-arrow') ||
            curr.classList.contains('progress-container') ||
            curr.classList.contains('status-container')
        ))) {
          curr = next;
          continue;
        }
        if (curr === logEl._lastRenderedLine?.el) logEl._lastRenderedLine = null;
        logEl.removeChild(curr);
        removed++;
        curr = next;
      }
      logEl._lineCount -= removed;
      logEl._lastScrollTop = (logEl._scrollEl || logEl).scrollTop;
    }
    return lines.length;
}

function triggerRaf(logEl) {
    // Don't schedule any DOM work for hidden tabs. Lines stay in _pendingLines
    // and are flushed in a single pass when the user switches to this tab.
    if (!isLogPanelVisible(logEl)) {
        logEl._hasUnflushed = true;
        return;
    }
    logEl._rafPending = true;
    setTimeout(() => {
      requestAnimationFrame(() => {
        logEl._rafPending = false;
        const count = flushPendingLogsSync(logEl);
        if (logEl._autoFollow && !logEl._programmaticScroll && isLogPanelVisible(logEl)) {
          const scrollEl = logEl._scrollEl || logEl;
          scrollEl.scrollTop = scrollEl.scrollHeight;
          logEl._lastScrollTop = scrollEl.scrollTop;
        }
        logEl._updateScrollBtn?.();
      });
    }, 0);
}
function clearLog(logEl) {
  if (logEl._scrollListener) {
    (logEl._scrollEl || logEl).removeEventListener('scroll', logEl._scrollListener);
    logEl._scrollListener = null;
    logEl._hasScrollListener = false;
    logEl._scrollBtnHandler = null;
  }
  if (logEl._wheelListener) {
    (logEl._scrollEl || logEl).removeEventListener('wheel', logEl._wheelListener);
    logEl.removeEventListener('wheel', logEl._wheelListener);
    logEl._wheelListener = null;
  }
  if (logEl._collapseScrollTimer) {
    clearTimeout(logEl._collapseScrollTimer);
    logEl._collapseScrollTimer = null;
  }
  logEl._scrollEl = null;
  if (logEl._fragTicker) {
    clearInterval(logEl._fragTicker);
    logEl._fragTicker = null;
  }
  logEl._scrollBtn?.remove();
  logEl._scrollBtn = null;
  logEl.innerHTML = '';
  logEl._lineCount = 0;
  logEl._hasError = false;
  logEl._hasMerged = false;
  logEl._hasDownloadError = false;
  logEl._hasCompletedFile = false;
  logEl._fragTracker = { downloaded: 0, liveEdge: 0 };
  logEl._destinationList = [];
  logEl._isExited = false;
  logEl._savedPaused = false;
  logEl._autoFollow = true;
  logEl._programmaticScroll = false;
  logEl._lastScrollTop = 0;
  logEl._pendingLines = []; logEl._lastRenderedLine = null;
  logEl._rafPending = false;
  logEl._hasUnflushed = false;
  
  logEl._progressContainer = null;
  logEl._statusContainer = null;
  logEl._liveProgressMap = null;
  logEl._liveProgressEls = null;
  logEl._currentAutoCollapse = null;
  logEl._lastCapturedName = null;

  logEl.closest('.terminal-wrap')?.classList.remove('collapsed');
}


function markBodyStart(logEl) {
  logEl._isExited = false;
  logEl._lastCapturedName = '';
  logEl._run = describeRun(logEl); // the form may hold the next link by the time this run ends
  const m = document.createElement('div');
  m.className = 'log-body-start';
  logEl.appendChild(m);
  logEl.setAttribute('data-log-el', '1');

  const scrollEl = logEl.closest('.content');
  logEl._scrollEl = scrollEl;

  const svgUp   = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none"><polyline points="18 15 12 9 6 15" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const svgDown = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none"><polyline points="6 9 12 15 18 9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  logEl._scrollBtn?.remove();

  const btn = document.createElement('div');
  btn.className = 'log-scroll-btn';
  btn.style.display = 'none';
  logEl.closest('.terminal-wrap').appendChild(btn);
  logEl._scrollBtn = btn;

  logEl._autoFollow = true;
  logEl._programmaticScroll = false;

  const updateBtn = () => {
    if (!isLogPanelVisible(logEl)) {
      btn.style.display = 'none';
      return;
    }
    const maxScroll = scrollEl.scrollHeight - scrollEl.clientHeight;
    if (maxScroll <= 20) {
      btn.style.display = 'none';
      return;
    }
    btn.style.display = 'flex';

    if (logEl._autoFollow) {
      btn.innerHTML = svgUp;
      btn.title = 'Scroll to top (pauses auto-scroll)';
    } else {
      btn.innerHTML = svgDown;
      btn.title = 'Scroll to bottom (resumes auto-scroll)';
    }
  };
  logEl._updateScrollBtn = updateBtn;

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (logEl._autoFollow) {
      // 1-click jump to TOP
      logEl._autoFollow = false;
      if (logEl._collapseScrollTimer) {
        clearTimeout(logEl._collapseScrollTimer);
        logEl._collapseScrollTimer = null;
      }
      logEl._programmaticScroll = true;
      scrollEl.scrollTo({ top: 0, behavior: 'auto' });
      scrollEl.scrollTop = 0;
      logEl._lastScrollTop = 0;
      updateBtn();
      requestAnimationFrame(() => {
        scrollEl.scrollTop = 0;
        logEl._lastScrollTop = 0;
        logEl._programmaticScroll = false;
        updateBtn();
      });
    } else {
      // 1-click jump to BOTTOM
      logEl._autoFollow = true;
      logEl._programmaticScroll = true;
      scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'auto' });
      scrollEl.scrollTop = scrollEl.scrollHeight;
      logEl._lastScrollTop = scrollEl.scrollTop;
      updateBtn();
      requestAnimationFrame(() => {
        scrollEl.scrollTop = scrollEl.scrollHeight;
        logEl._lastScrollTop = scrollEl.scrollTop;
        logEl._programmaticScroll = false;
        updateBtn();
      });
    }
  });

  logEl._scrollBtnHandler = () => {
    if (logEl._programmaticScroll) return;
    const currentScrollTop = scrollEl.scrollTop;
    const prevScrollTop = logEl._lastScrollTop !== undefined ? logEl._lastScrollTop : currentScrollTop;
    logEl._lastScrollTop = currentScrollTop;

    const distanceFromBottom = scrollEl.scrollHeight - currentScrollTop - scrollEl.clientHeight;
    // If the user scrolled UP by even 1px, immediately pause auto-follow to prevent rubberbanding
    if (currentScrollTop < prevScrollTop - 1) {
      logEl._autoFollow = false;
      if (logEl._collapseScrollTimer) {
        clearTimeout(logEl._collapseScrollTimer);
        logEl._collapseScrollTimer = null;
      }
    } else if (distanceFromBottom <= 15) {
      // Re-engage auto-follow only when scrolled all the way to the bottom
      logEl._autoFollow = true;
    }
    updateBtn();
  };

  logEl._scrollListener = () => {
    if (!isLogPanelVisible(logEl)) return;
    logEl._scrollBtnHandler?.();
  };
  scrollEl.addEventListener('scroll', logEl._scrollListener, { passive: true });

  logEl._wheelListener = (e) => {
    if (e.deltaY < 0) {
      // User is wheeling UP — immediately kill auto-follow and any delayed scroll
      logEl._autoFollow = false;
      if (logEl._collapseScrollTimer) {
        clearTimeout(logEl._collapseScrollTimer);
        logEl._collapseScrollTimer = null;
      }
      updateBtn();
    }
  };
  scrollEl.addEventListener('wheel', logEl._wheelListener, { passive: true });
  logEl.addEventListener('wheel', logEl._wheelListener, { passive: true });
}

function convertSubOnlyErrorsToWarnings(logEl) {
  if (!logEl) return;
  logEl._hasDownloadError = false;
  if (logEl._pendingLines && logEl._pendingLines.length > 0) {
    for (const item of logEl._pendingLines) {
      if (item && item.text && /subscriber-only content/i.test(item.text)) {
        item.cls = 'warning line-subonly-resolved';
        item.text = item.text.replace(/\bERROR:\s*/i, 'WARNING: ').replace(/✖/g, '⚠');
      }
    }
  }
  const errNodes = logEl.querySelectorAll('.line-error, .line-stderr');
  errNodes.forEach(node => {
    if (/subscriber-only content/i.test(node.textContent)) {
      node.classList.remove('line-error', 'line-stderr');
      node.classList.add('line-warning', 'line-subonly-resolved');
      node.textContent = node.textContent.replace(/\bERROR:\s*/i, 'WARNING: ').replace(/✖/g, '⚠');
    }
  });
}

function collapseLogBody(logEl, failed, trailingCount, withViewErrors) {
  flushPendingLogsSync(logEl);
  trailingCount = trailingCount !== undefined ? trailingCount : 0;
  const sentinel = logEl.querySelector('.log-body-start');
  if (!sentinel) return;
  const all = Array.from(logEl.children);
  const start = all.indexOf(sentinel);
  const bodyLines = trailingCount > 0 ? all.slice(start + 1, all.length - trailingCount) : all.slice(start + 1);
  if (bodyLines.length === 0) { sentinel.remove(); return; }

  if (withViewErrors) {
    const isErr = el => el.classList.contains('line-error') ||
                        el.classList.contains('line-warning') ||
                        el.classList.contains('line-blocked') ||
                        el.classList.contains('line-stderr');
    const errLines   = bodyLines.filter(isErr);
    const otherLines = bodyLines.filter(el => !isErr(el));

    const detail = document.createElement('div');
    detail.className = 'log-detail';
    otherLines.forEach(el => detail.appendChild(el));
    sentinel.replaceWith(detail);

    const errDetail = document.createElement('div');
    errDetail.className = 'log-detail';
    errLines.forEach(el => errDetail.appendChild(el));

    if (errLines.length > 0) {
      const btn = document.createElement('button');
      btn.className = 'log-view-errors-btn';
      btn.textContent = `View errors (${errLines.length} lines)`;
      btn.addEventListener('click', () => {
        const open = errDetail.classList.toggle('open');
        logEl.closest('.terminal-wrap')?.classList.toggle('collapsed', !open);
        btn.textContent = open ? 'Hide errors' : `View errors (${errLines.length} lines)`;
        if (open) { const se = logEl._scrollEl || logEl; se.scrollTop = se.scrollHeight; }
      });
      logEl.appendChild(btn);
      logEl.appendChild(errDetail);
    }
  } else {
    const isVisible = failed
      ? el => el.classList.contains('line-error') || el.classList.contains('line-warning') || el.classList.contains('line-stderr') || el.classList.contains('line-blocked') || el.classList.contains('line-success')
      : el => el.classList.contains('line-success') || (el.classList.contains('line-error') && !el.classList.contains('line-subonly-resolved')) || (el.classList.contains('line-warning') && !el.classList.contains('line-subonly-resolved'));

    const detail = document.createElement('div');
    detail.className = 'log-collapse-container';
    bodyLines.forEach(el => {
      if (isVisible(el)) el.classList.add('keep-visible');
      detail.appendChild(el);
    });
    sentinel.replaceWith(detail);

    const arrow = document.createElement('div');
    arrow.className = 'log-expand-arrow';
    arrow.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none"><polyline points="6 9 12 15 18 9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    arrow.addEventListener('click', () => {
      const open = detail.classList.toggle('open');
      arrow.classList.toggle('open', open);
      logEl.closest('.terminal-wrap')?.classList.toggle('collapsed', !open);
      if (open) { const se = logEl._scrollEl || logEl; se.scrollTop = se.scrollHeight; }
    });
    logEl.appendChild(arrow);
  }

  logEl.closest('.terminal-wrap')?.classList.add('collapsed');
  if (logEl._autoFollow) {
    if (logEl._collapseScrollTimer) clearTimeout(logEl._collapseScrollTimer);
    logEl._collapseScrollTimer = setTimeout(() => {
      logEl._collapseScrollTimer = null;
      if (!logEl._autoFollow || logEl._programmaticScroll) return;
      const scrollEl = logEl.closest('.content');
      if (scrollEl) {
        const distanceFromBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
        if (distanceFromBottom <= 80) {
          scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'smooth' });
        }
      }
    }, 260);
  }

  logEl._scrollBtnHandler?.();
}

// What a run was, read from its tool's form, for its History entry.
function describeRun(logEl) {
  let toolName = 'Unknown Tool';
  let source = '';
  let output = '';
  let downloadName = '';
  const ts = new Date().toISOString();
  const id = Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  
  if (logEl.id === 'yd-log') {
    toolName = 'yt-dlp';
    source = document.getElementById('yd-url')?.value.trim();
    output = document.getElementById('yd-output')?.value.trim();
  } else if (logEl.id === 'batch-log') {
    toolName = 'Batch Downloader';
    const urls = (document.getElementById('batch-urls')?.value.trim() || '').split('\n').filter(l => l.trim() && !l.startsWith('#'));
    source = `${urls.length} URL(s)`;
    output = document.getElementById('batch-output')?.value.trim();
  } else if (logEl.id === 'ls-log') {
    toolName = 'Live Archiver';
    source = document.getElementById('ls-url')?.value.trim();
    output = document.getElementById('ls-output')?.value.trim();
  } else if (logEl.id === 'm3-log') {
    toolName = 'M3U8 Downloader';
    source = document.getElementById('m3-url')?.value.trim();
    output = document.getElementById('m3-output')?.value.trim();
  } else if (logEl.id === 'gdl-log') {
    toolName = 'gallery-dl';
    source = document.getElementById('gdl-url')?.value.trim();
    output = document.getElementById('gdl-output')?.value.trim();
  } else if (logEl.id === 'sp-log') {
    toolName = 'Video Splitter';
    source = document.getElementById('sp-file')?.value.trim();
    output = document.getElementById('sp-output')?.value.trim() || source;
    if (!downloadName && source) downloadName = source.split(/[\\/]/).pop();
  } else if (logEl.id === 'concat-log') {
    toolName = 'Video Concatenator';
    const list = document.getElementById('concat-file-list');
    const items = list ? Array.from(list.querySelectorAll('.sortable-item')).length : 0;
    source = `${items} File(s)`;
    output = document.getElementById('concat-output-dir')?.value.trim();
    const customOut = document.getElementById('concat-output-name')?.value.trim();
    if (customOut) downloadName = customOut;
  } else if (logEl.id === 'mg-log') {
    toolName = 'Video Merger';
    const list = document.getElementById('mg-file-list');
    const items = list ? Array.from(list.querySelectorAll('.sortable-item')).length : 0;
    source = `${items} File(s)`;
    output = document.getElementById('mg-output-dir')?.value.trim();
    const customOut = document.getElementById('mg-output-name')?.value.trim();
    if (customOut) downloadName = customOut;
  } else if (logEl.id === 'enc-log') {
    toolName = 'Video Encoder';
    const list = document.getElementById('enc-file-list');
    const items = list ? Array.from(list.querySelectorAll('.sortable-item')).map(el => el.dataset.path) : [];
    source = items.length > 0 ? (items.length === 1 ? items[0] : `${items.length} File(s)`) : '';
    output = document.getElementById('enc-output-dir')?.value.trim() || '';
    if (!downloadName && items.length > 0) downloadName = items[0].split(/[\\/]/).pop();
  } else if (logEl.dataset.iaTool === '1') {
    toolName = 'Internet Archive';
    const upId = document.getElementById('ia-identifier-up')?.value.trim();
    const downRaw = document.getElementById('ia-identifier-down')?.value.trim();
    const downId = (window.parseIaLink && window.parseIaLink(downRaw)?.identifier) || downRaw;
    const editId = document.getElementById('ia-identifier-edit')?.value.trim();
    const id = upId || downId || editId || '';
    const files = Array.from(document.getElementById('ia-files')?.querySelectorAll('.sortable-item') || []).map(el => el.dataset.path);
    source = id ? `archive.org/details/${id}` : (files.length > 0 ? `${files.length} File(s)` : '');
    output = document.getElementById('ia-output')?.value.trim() || (id ? `archive.org/details/${id}` : '');
    if (!downloadName) {
      if (files.length > 0) downloadName = files[0].split(/[\\/]/).pop();
      else if (id) downloadName = id;
    }
  }
  
  if (!downloadName && source) {
    try {
      const urlObj = new URL(source);
      const pathPart = urlObj.pathname.split('/').filter(Boolean).pop();
      if (pathPart) downloadName = decodeURIComponent(pathPart);
    } catch (_) {
      downloadName = source.split(/[\\/]/).pop() || '';
    }
  }
  return { toolName, source, output, downloadName, id, ts };
}

// The entry for the run that just ended, with the name its log reported.
function finishedRun(logEl) {
  const run = logEl._run || describeRun(logEl);
  return { ...run, downloadName: logEl._lastCapturedName || run.downloadName, id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), ts: new Date().toISOString() };
}

function handleOutput(logEl, data, onExit) {
  switch (data.type) {
    case 'stdout':
    case 'stderr': {
      const stream = data.type;
      let cleanText = data.text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\[A\[K/g, '');
      
      // Before splitting on newlines/CRs, ensure overlapping messages (like "[download] Got error:" or "ERROR:" attached immediately after a progress string) are separated into newlines
      cleanText = cleanText.replace(/(\S)(\[(?:download|youtube|info|dashsegments|Merger|ExtractAudio)\])/g, '$1\n$2');
      cleanText = cleanText.replace(/(\S)(ERROR:|WARNING:)/g, '$1\n$2');

      if (logEl._streamBuffer === undefined) logEl._streamBuffer = '';
      logEl._streamBuffer += cleanText;
      
      let lines = logEl._streamBuffer.split(/[\r\n]/);
      logEl._streamBuffer = lines.pop() || '';
      
      lines.forEach(line => {
        if (line === '') return;

        if (/\[Twitch Sub-Only\] Resolved sub-only stream/i.test(line)) {
          convertSubOnlyErrorsToWarnings(logEl);
        }
        
        // Capture download filename / destination from stdout
        const nameMatch = line.match(/\[download\]\s+Destination:\s*(.+)/i)
          || line.match(/\[Merger\]\s+Merging formats into "([^"]+)"/i)
          || line.match(/\[ExtractAudio\]\s+Destination:\s*(.+)/i)
          || line.match(/\[Fixup.+\]\s+Fixing.+into "([^"]+)"/i)
          || line.match(/Output #0,\s*[^,]+,\s*to '([^']+)'/i)
          || line.match(/\[download\]\s+([^\n\r]+?)\s+has already been downloaded/i);

        if (nameMatch && nameMatch[1]) {
          const rawName = nameMatch[1].trim();
          const baseName = rawName.split(/[\\/]/).pop();
          if (baseName && !/\.(vtt|srt|ass|lrc|sub|sbv|webp|jpg|jpeg|png|info\.json)\b/i.test(baseName)) {
            logEl._lastCapturedName = baseName;
          }
        }

        if ((line.match(/\[download\]\s+([^\n\r]+?)\s+has already been downloaded/i) || line.includes('✔ Completed')) && !NON_MEDIA_FILE_RE.test(line)) {
          logEl._hasCompletedFile = true;
        }

        const isNonMediaDelete = /\.(vtt|srt|ass|lrc|sub|sbv|ttml|xml|json|webp|jpg|jpeg|png|gif|thumb)\b/i.test(line);
        if (line.includes('[Merger] Merging formats into') || (line.includes('Deleting original file') && !isNonMediaDelete)) {
          logEl._hasMerged = true;
          logEl._hasCompletedFile = true;
        }

        if (/ERROR:\s+(?:unable to download|Video unavailable|Private video|This video is)/i.test(line)) {
          logEl._hasDownloadError = true;
        }

        if (logEl.id === 'ls-log') {
          const prevLiveEdge = logEl._fragTracker ? logEl._fragTracker.liveEdge : 0;
          if (!logEl._fragTracker) logEl._fragTracker = { downloaded: 0, liveEdge: 0 };
          const dMatches = line.matchAll(/\(frag\s+(\d+)(?:\/(\d+))?\)/gi);
          for (const m of dMatches) {
            if (m[1]) logEl._fragTracker.downloaded = Math.max(logEl._fragTracker.downloaded, parseInt(m[1], 10));
            if (m[2]) logEl._fragTracker.liveEdge = Math.max(logEl._fragTracker.liveEdge, parseInt(m[2], 10));
          }
          const skipMatches = line.matchAll(/(?:Skipping fragment|fragment not found;?\s*Skipping fragment)\s+(\d+)/gi);
          for (const m of skipMatches) {
            if (m[1]) logEl._fragTracker.liveEdge = Math.max(logEl._fragTracker.liveEdge, parseInt(m[1], 10));
          }
          const liveEdgeMatch = line.match(/\[live\]\s+Detected live broadcast edge:\s*~?(\d[\d,]*)/i);
          if (liveEdgeMatch) {
            logEl._fragTracker.liveEdge = Math.max(logEl._fragTracker.liveEdge, parseInt(liveEdgeMatch[1].replace(/,/g, ''), 10));
          }

          // Real-time ticking ticker: increments liveEdge +1 every 2.0s while stream is ongoing
          if (!logEl._fragTicker && logEl._fragTracker.liveEdge > 0) {
            logEl._fragTicker = setInterval(() => {
              if (logEl._isExited || logEl._hasMerged) {
                clearInterval(logEl._fragTicker);
                logEl._fragTicker = null;
                return;
              }
              if (logEl._fragTracker && logEl._fragTracker.liveEdge > 0) {
                logEl._fragTracker.liveEdge += 1;
                if (logEl._liveProgresses && logEl._liveProgresses.size > 0) {
                  for (const [tId, prog] of logEl._liveProgresses.entries()) {
                    if (prog && prog.text && /\(frag\s+\d+/i.test(prog.text)) {
                      prog.text = prog.text.replace(/\(frag\s+(\d+)(?:\/(?:\?|\d+|live))?\)/i, (match, curStr) => {
                        const cur = parseInt(curStr, 10);
                        const maxVal = Math.max(cur, logEl._fragTracker.liveEdge);
                        return `(frag ${cur} / ${maxVal})`;
                      });
                    }
                  }
                  triggerRaf(logEl);
                }
              }
            }, 2000);
          }

          if (logEl._fragTracker && logEl._liveProgresses && logEl._liveProgresses.size > 0) {
            const liveEdge = logEl._fragTracker.liveEdge || 0;
            for (const [tId, prog] of logEl._liveProgresses.entries()) {
              if (prog && prog.text && /\(frag\s+\d+/i.test(prog.text)) {
                prog.text = prog.text.replace(/\(frag\s+(\d+)(?:\/(?:\?|\d+|live))?\)/i, (match, curStr) => {
                  const cur = parseInt(curStr, 10);
                  if (liveEdge > 0) {
                    const maxVal = Math.max(cur, liveEdge);
                    return `(frag ${cur} / ${maxVal})`;
                  }
                  return `(frag ${cur} / live)`;
                });
              }
            }
          }
        }

        let cls = classifyLine(line, stream, logEl);
        
        // Intercept access restrictions (members-only, private, age-gated)
        if (/(Join this channel to get access|members-only content|Sign in to confirm your age|Private video|Video unavailable|Sign in to verify|confirm you are on the right network)/i.test(line)) {
            cls = 'blocked';
            line = line.replace(/ERROR:\s*/i, 'RESTRICTED: ');
            // Prevent this from flagging the entire batch run as an error
            if (logEl) logEl._hasError = false; 
        }
        
        appendLog(logEl, line, cls);
      });
      break;
    }
    case 'error':   appendLog(logEl, '⚠ ' + data.text, 'error'); break;
    case 'exit': {
      if (logEl._isExited) break;
      logEl._isExited = true;
      if (window._clearProgress) window._clearProgress(logEl.id);

      if (logEl._fragTicker) {
        clearInterval(logEl._fragTicker);
        logEl._fragTicker = null;
      }

      if (logEl._streamBuffer) {
        let cls = classifyLine(logEl._streamBuffer, 'stdout', logEl);
        appendLog(logEl, logEl._streamBuffer, cls);
        logEl._streamBuffer = '';
      }
      if (logEl._liveProgresses && logEl._liveProgresses.size > 0) {
        logEl._liveProgresses.clear();
        triggerRaf(logEl);
      }
      logEl._currentAutoCollapse = null;

      const isStopped = data.code === null;
      const ft = logEl._fragTracker;
      const isLiveStream = (logEl.id === 'ls-log') && ft && (ft.downloaded > 0 || ft.liveEdge > 0);
      const isCompleteLive = !isStopped && isLiveStream && ft.liveEdge > 0 && (
        ft.downloaded >= ft.liveEdge ||
        (ft.liveEdge - ft.downloaded <= 3 && logEl._hasMerged)
      );

      const hadErrors = !!logEl._hasError || !!logEl._hasDownloadError;

      // Determine if the process actually completed its objective successfully
      let actuallyCompleted = false;
      if (!isStopped) {
        if (isLiveStream) {
          actuallyCompleted = isCompleteLive;
        } else if (logEl.dataset.iaTool === '1') {
          // Internet Archive upload/edit/download only emits exit code 0 when all operations succeeded
          actuallyCompleted = data.code === 0;
        } else if (logEl.id === 'concat-log' || logEl.id === 'mg-log' || logEl.id === 'sp-log' || logEl.id === 'enc-log' || logEl.id === 'dup-log') {
          actuallyCompleted = data.code === 0;
        } else if (data.code === 0 || (data.code === 1 && (logEl._hasMerged || (logEl._hasCompletedFile && (!logEl._hasDownloadError || logEl._batchStats))))) {
          if (logEl._hasMerged || logEl._hasCompletedFile) {
            actuallyCompleted = true;
          } else if (!logEl._hasDownloadError && data.code === 0) {
            actuallyCompleted = true;
          }
        }
      }

      let failed = !actuallyCompleted;
      logEl._hasError = false;
      logEl._hasMerged = false;
      logEl._hasDownloadError = false;
      logEl._hasCompletedFile = false;
      const bs = logEl._batchStats;
      logEl._batchStats = null;
      
      const getExitMsg = (c) => {
        if (c === null) return 'Process was manually stopped or interrupted';
        if (c === 1) return 'General error (e.g., video unavailable, network issue, or partial failure)';
        if (c === 2) return 'Invalid arguments or configuration error';
        if (c === 130 || c === 3221225786) return 'Process was terminated or interrupted';
        if (c === 137) return 'Process killed (e.g., out of memory)';
        return `Unknown error (code ${c})`;
      };

      if (!failed) {
        convertSubOnlyErrorsToWarnings(logEl);
      }

      let trailingCount = 0;
      if (isStopped) {
        if (isLiveStream || logEl.id === 'ls-log') {
          const fragCount = ft ? ft.downloaded : 0;
          if (fragCount > 0) {
            appendLog(logEl, `⏹ Live archiver stopped (captured ${fragCount.toLocaleString()} fragments).`, 'warning');
          } else {
            appendLog(logEl, '⏹ Live archiver stopped.', 'warning');
          }
          appendLog(logEl, '📁 Incomplete files retained in temporary folder to prevent mixing with complete downloads.', 'info');
          trailingCount += 2;
        }
        appendLog(logEl, '⏹ Process was manually stopped.', 'warning');
        trailingCount += 1;
        if (logEl._currentIaJob && window.api && window.api.addHistory) {
          logEl._currentIaJob.status = 'stopped';
          if (!window.shouldRecordHistory || window.shouldRecordHistory(logEl._currentIaJob)) {
            window.api.addHistory(logEl._currentIaJob).then(() => {
              if (window._refreshHistory) window._refreshHistory();
            });
          }
          logEl._currentIaJob = null;
        } else if (!logEl._savedPaused && logEl.dataset.iaTool !== '1' && window.api && window.api.addHistory) {
          const run = finishedRun(logEl);
          const entry = { id: run.id, date: run.ts, tool: run.toolName, name: run.downloadName, source: run.source, output: run.output, status: 'stopped' };
          if (run.source && (!window.shouldRecordHistory || window.shouldRecordHistory(entry))) {
            window.api.addHistory(entry).then(() => {
              if (window._refreshHistory) window._refreshHistory();
            });
          }
        }
        logEl._savedPaused = false;
      } else if (!failed) {
        if (isLiveStream && isCompleteLive) {
          appendLog(logEl, `✔ Fragment verification: 100% complete (All ${ft.downloaded.toLocaleString()} fragments captured)`, 'success');
          trailingCount += 1;
        }
        if (bs && bs.failed > 0) {
          const ok = bs.total - bs.failed;
          appendLog(logEl, `⚠ ${ok} download${ok !== 1 ? 's' : ''} finished successfully, ${bs.failed} failed. See failed_downloads.txt`, 'warning');
          trailingCount += 1;
        } else if (hadErrors) {
          appendLog(logEl, '✔ Process completed successfully, but reported errors.', 'warning');
          trailingCount += 1;
        } else {
          appendLog(logEl, '✔ Process finished successfully.', 'success');
          trailingCount += 1;
        }
        
        if (getSetting('show-notifications') && window.api.showNotification) {
          let notifBody = 'Job completed successfully!';
          if (bs && bs.failed > 0) {
            notifBody = 'Batch completed with some errors.';
          } else if (hadErrors) {
            notifBody = 'Job completed successfully, but reported errors.';
          }
          window.api.showNotification({ 
            title: 'nyx-dlp', 
            body: notifBody
          });
        }
        
        // Save to History
        if (window.api.addHistory) {
          const { toolName, source, output, downloadName, id, ts } = finishedRun(logEl);

          if (logEl._currentIaJob) {
            logEl._currentIaJob.status = (bs && bs.failed > 0) ? 'partial' : 'success';
            if (!window.shouldRecordHistory || window.shouldRecordHistory(logEl._currentIaJob)) {
              window.api.addHistory(logEl._currentIaJob).then(() => {
                if (window._refreshHistory) window._refreshHistory();
              });
            }
            logEl._currentIaJob = null;
          } else if (source || output) {
            const entry = {
              id,
              date: ts,
              tool: toolName,
              name: downloadName,
              source,
              output,
              status: (bs && bs.failed > 0) ? 'partial' : 'success'
            };
            if (!window.shouldRecordHistory || window.shouldRecordHistory(entry)) {
              window.api.addHistory(entry).then(() => {
                if (window._refreshHistory) window._refreshHistory();
              });
            }
          }
        }
      } else if (bs && bs.failed > 0) {
        const ok = bs.total - bs.failed;
        if (data.code !== 0) appendLog(logEl, `✖ Process exited: ${getExitMsg(data.code)}`, 'error');
        else if (ok > 0) appendLog(logEl, '⚠ Process completed partially, but reported errors (exit code 0).', 'warning');
        else appendLog(logEl, '✖ Process reported errors (exit code 0).', 'error');
        appendLog(logEl, `⚠ ${ok} download${ok !== 1 ? 's' : ''} finished successfully, ${bs.failed} failed. See failed_downloads.txt`, 'warning');
        trailingCount += 2;
        if (logEl._currentIaJob && window.api && window.api.addHistory) {
          logEl._currentIaJob.status = 'partial';
          if (!window.shouldRecordHistory || window.shouldRecordHistory(logEl._currentIaJob)) {
            window.api.addHistory(logEl._currentIaJob).then(() => {
              if (window._refreshHistory) window._refreshHistory();
            });
          }
          logEl._currentIaJob = null;
        }
      } else {
        if (isLiveStream) {
          const totalStr = ft.liveEdge > 0 ? ft.liveEdge.toLocaleString() : 'unknown';
          const diffStr = ft.liveEdge > ft.downloaded ? ` (${(ft.liveEdge - ft.downloaded).toLocaleString()} fragments missing before stream was removed)` : '';
          appendLog(logEl, `⚠ Fragment verification: Partial — captured ${ft.downloaded.toLocaleString()} / ${totalStr} fragments${diffStr}`, 'warning');
          appendLog(logEl, `📁 Incomplete files retained in temporary folder to prevent mixing with complete downloads.`, 'info');
          trailingCount += 2;
        }
        if (data.code !== 0) {
          appendLog(logEl, `✖ Process exited: ${getExitMsg(data.code)}`, 'error');
        } else {
          appendLog(logEl, '✖ Process reported errors (exit code 0).', 'error');
        }
        trailingCount += 1;
        if (logEl._currentIaJob && window.api && window.api.addHistory) {
          logEl._currentIaJob.status = 'failed';
          if (!window.shouldRecordHistory || window.shouldRecordHistory(logEl._currentIaJob)) {
            window.api.addHistory(logEl._currentIaJob).then(() => {
              if (window._refreshHistory) window._refreshHistory();
            });
          }
          logEl._currentIaJob = null;
        }
      }

      // A failed or stopped M3U8 run keeps its whole log on screen; collapsing it looked like the log was cleared.
      // The Duplicate Finder's log is its result list, so it stays open too.
      if (logEl.id !== 'dup-log' && !(failed && logEl.id === 'm3-log')) collapseLogBody(logEl, failed, trailingCount, (bs && bs.failed > 0));
      if (onExit) onExit(data.code);
      break;
    }
  }
}

// ── Global Terminal Button Handlers ────────────────────────
document.addEventListener('click', (e) => {
  const scrollBtn = e.target.closest('.btn-term-scroll');
  if (scrollBtn) {
    const targetId = scrollBtn.dataset.terminal;
    const logEl = document.getElementById(targetId);
    if (logEl) {
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  const copyBtn = e.target.closest('.btn-term-copy');
  if (copyBtn) {
    const targetId = copyBtn.dataset.terminal;
    const logEl = document.getElementById(targetId);
    if (logEl) {
      navigator.clipboard.writeText(logEl.innerText).then(() => {
        const originalHtml = copyBtn.innerHTML;
        copyBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>';
        setTimeout(() => copyBtn.innerHTML = originalHtml, 2000);
      });
    }
  }
});
