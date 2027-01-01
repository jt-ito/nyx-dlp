/* ── 9. Internet Archive ───────────────────────────────────── */
(function () {
  const log = document.getElementById('ia-log');

  const modeBtns = document.querySelectorAll('#ia-mode-toggle .segment');
  const uploadForm = document.getElementById('ia-upload-form');
  const editForm = document.getElementById('ia-edit-form');
  const downloadForm = document.getElementById('ia-download-form');

  let currentPid = null;
  let stopPending = false; // Stop pressed before the pid arrived: stop this tool's process once it does (never stopScript() with no pid — that kills every tool's jobs).
  let currentMode = 'upload';

  // ── Concurrent upload tabs (browser-tab style) ────────────────────────────
  // Each tab is its own independent upload session: its own form field values
  // while unsent ('draft'), its own output log once started, so several
  // uploads can run at once and you switch between them like browser tabs.
  // tabId -> { id, status: 'draft'|'running'|'done'|'error'|'stopped', label,
  //            tabEl, viewEl, log, pid, opts, snapshot, _stopRequested }
  const uploadTabs = new Map();
  let selectedTabId = null;
  let activeUploadCount = 0;
  // Queued tabs run one at a time, in the order Upload to IA was pressed, with a
  // 30s gap after the previous one fully finishes. Concurrent tabs bypass this.
  const QUEUE_GAP_MS = 30000;
  let queueOrder = [];        // tab ids waiting to start, in order
  let queueRunningTab = null; // the queued tab currently uploading
  let queueTimer = null;
  let queueNextAt = 0;

  // Shows the plain shared log (edit/download) vs. the tab-based upload UI.
  // The upload output console is always visible (like every other tool's), not
  // just once you've started a job — only the tab strip is conditional (no point
  // showing tabs until there's more than one upload open).
  function updateIaTerminalVisibility() {
    const singleWrap = document.getElementById('ia-single-terminal-wrap');
    const jobHost = document.getElementById('ia-upload-terminal-host');
    const jobsBar = document.getElementById('ia-jobs-bar');
    const isUpload = currentMode === 'upload';
    if (singleWrap) singleWrap.classList.toggle('hidden', isUpload);
    if (jobHost) jobHost.classList.toggle('hidden', !isUpload);
    if (jobsBar) jobsBar.classList.toggle('hidden', !isUpload || uploadTabs.size <= 1);
  }

  // Mode switching
  modeBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      modeBtns.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const mode = btn.dataset.mode;
      currentMode = mode;
      if (mode === 'upload') {
        uploadForm.style.display = '';
        uploadForm.classList.remove('hidden');
        editForm.style.display = 'none';
        editForm.classList.add('hidden');
        downloadForm.style.display = 'none';
        downloadForm.classList.add('hidden');
      } else if (mode === 'edit') {
        uploadForm.style.display = 'none';
        uploadForm.classList.add('hidden');
        editForm.style.display = '';
        editForm.classList.remove('hidden');
        downloadForm.style.display = 'none';
        downloadForm.classList.add('hidden');
      } else {
        uploadForm.style.display = 'none';
        uploadForm.classList.add('hidden');
        editForm.style.display = 'none';
        editForm.classList.add('hidden');
        downloadForm.style.display = '';
        downloadForm.classList.remove('hidden');
      }
      updateIaTerminalVisibility();
      if (currentMode === 'upload' && selectedTabId) {
        const tab = uploadTabs.get(selectedTabId);
        if (tab) activateLogView(tab.log);
      }
    });
  });

  document.getElementById('ia-upload-clear').addEventListener('click', () => {
    const tab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
    if (tab && tab.log) clearLog(tab.log);
  });
  document.getElementById('ia-edit-clear').addEventListener('click', () => clearLog(log));
  document.getElementById('ia-download-clear').addEventListener('click', () => clearLog(log));

  // Reset Info Modal Logic
  const resetBtn = document.getElementById('ia-upload-reset');
  const resetModal = document.getElementById('ia-reset-modal');
  const resetCancel = document.getElementById('ia-reset-cancel');
  const resetSubmit = document.getElementById('ia-reset-submit');

  resetBtn.addEventListener('click', () => {
    resetModal.style.display = 'flex';
  });
  resetCancel.addEventListener('click', () => {
    resetModal.style.display = 'none';
  });
  function normalizeIdentifier(str) {
    if (!str) return '';
    return str.toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
  }

  function triggerCharCountPop(counterEl) {
    if (!counterEl) return;
    counterEl.classList.remove('char-count-pop');
    void counterEl.offsetWidth; // Force CSS reflow to re-trigger animation
    counterEl.classList.add('char-count-pop');
  }

  // Helper for character count updates
  function updateCharCount(inputEl, counterEl) {
    if (!inputEl || !counterEl) return;
    const len = inputEl.value.length;
    counterEl.classList.remove('char-count-warn', 'char-count-valid', 'char-count-error', 'char-count-limit');
    if (len === 0) {
      counterEl.textContent = '0 / 100';
      counterEl.classList.add('char-count-warn');
    } else if (len < 5) {
      counterEl.textContent = `${len} / 100 (min 5)`;
      counterEl.classList.add('char-count-warn');
    } else if (len > 100) {
      counterEl.textContent = `${len} / 100 (max 100)`;
      counterEl.classList.add('char-count-error');
    } else {
      counterEl.textContent = `${len} / 100`;
      counterEl.classList.add('char-count-valid');
    }
  }

  function setupIdentifierInput(inputEl, counterEl, onUserModified) {
    if (!inputEl || !counterEl) return;

    counterEl.addEventListener('animationend', () => {
      counterEl.classList.remove('char-count-pop');
    });

    // Block typing past 100 characters and trigger pop animation
    inputEl.addEventListener('keydown', (e) => {
      // Allow control keys, shortcuts (Ctrl/Cmd+A, C, V, X, Z), navigation, backspace, delete
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Tab', 'Home', 'End', 'Enter', 'Escape'].includes(e.key)) return;

      if (e.key.length === 1) { // Single printable character
        const selectedLength = inputEl.selectionEnd - inputEl.selectionStart;
        const currentLength = inputEl.value.length;
        const resultingLength = currentLength - selectedLength + 1;

        if (resultingLength > 100) {
          e.preventDefault();
          triggerCharCountPop(counterEl);
        }
      }
    });

    // Paste handling: normalize pasted text, allow full text even if > 100 chars
    inputEl.addEventListener('paste', (e) => {
      e.preventDefault();
      const pasted = (e.clipboardData || window.clipboardData).getData('text');
      const normalized = normalizeIdentifier(pasted);
      const start = inputEl.selectionStart;
      const end = inputEl.selectionEnd;
      const before = inputEl.value.substring(0, start);
      const after = inputEl.value.substring(end);
      const combined = before + normalized + after;
      inputEl.value = combined;
      const newPos = start + normalized.length;
      inputEl.selectionStart = newPos;
      inputEl.selectionEnd = newPos;
      counterEl.classList.remove('char-count-pop');
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      updateCharCount(inputEl, counterEl);
      if (onUserModified) onUserModified(true);
    });

    // Normalize on blur
    inputEl.addEventListener('blur', () => {
      if (inputEl.value) {
        inputEl.value = normalizeIdentifier(inputEl.value);
        counterEl.classList.remove('char-count-pop');
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        updateCharCount(inputEl, counterEl);
      }
    });

    // General input listener
    inputEl.addEventListener('input', (e) => {
      if (e.isTrusted && onUserModified) {
        onUserModified(e.target.value.length > 0);
      }
      counterEl.classList.remove('char-count-pop');
      updateCharCount(inputEl, counterEl);
    });

    updateCharCount(inputEl, counterEl);
  }

  const iaIdUp = document.getElementById('ia-identifier-up');
  const iaIdUpCount = document.getElementById('ia-identifier-up-count');
  const iaIdEdit = document.getElementById('ia-identifier-edit');
  const iaIdEditCount = document.getElementById('ia-identifier-edit-count');
  const iaIdDown = document.getElementById('ia-identifier-down');
  const iaTitle = document.getElementById('ia-title');

  let idModifiedByUser = !!(iaIdUp && iaIdUp.value);
  let titleModifiedByUser = !!(iaTitle && iaTitle.value);
  let collectionModifiedByUser = false;

  setupIdentifierInput(iaIdUp, iaIdUpCount, (modified) => {
    idModifiedByUser = modified !== undefined ? modified : true;
  });
  setupIdentifierInput(iaIdEdit, iaIdEditCount);

  // ── Upload form field snapshot (captured per-tab so switching between a
  // draft tab and a running/finished tab doesn't lose what you were typing) ──
  function blankFieldSnapshot() {
    return {
      files: [], identifier: '', title: '', description: '', subject: '',
      collection: 'opensource_movies', creator: '', dateY: '', dateM: '', dateD: '',
      language: '', license: '', mediatype: '', noDerive: false,
      idModifiedByUser: false, titleModifiedByUser: false, collectionModifiedByUser: false
    };
  }

  function captureFieldSnapshot() {
    return {
      files: Array.from(document.getElementById('ia-files').querySelectorAll('.sortable-item')).map(el => el.dataset.path),
      identifier: iaIdUp?.value || '',
      title: iaTitle?.value || '',
      description: document.getElementById('ia-description')?.value || '',
      subject: document.getElementById('ia-subject')?.value || '',
      collection: document.getElementById('ia-collection')?.value || 'opensource_movies',
      creator: document.getElementById('ia-creator')?.value || '',
      dateY: document.getElementById('ia-date-y')?.value || '',
      dateM: document.getElementById('ia-date-m')?.value || '',
      dateD: document.getElementById('ia-date-d')?.value || '',
      language: document.getElementById('ia-language')?.value || '',
      license: document.getElementById('ia-license')?.value || '',
      mediatype: document.getElementById('ia-mediatype')?.value || '',
      noDerive: document.getElementById('ia-noderive')?.checked || false,
      idModifiedByUser, titleModifiedByUser, collectionModifiedByUser
    };
  }

  function applyFieldSnapshot(snap) {
    const fileList = document.getElementById('ia-files');
    if (fileList) {
      fileList.innerHTML = '<div class="sortable-empty-state">No files selected. Use the browse button to add files.</div>';
      (snap.files || []).forEach(p => window.addSortableItem?.(fileList, p));
    }
    if (iaIdUp) iaIdUp.value = snap.identifier || '';
    updateCharCount(iaIdUp, iaIdUpCount);
    if (iaTitle) iaTitle.value = snap.title || '';
    const iaDesc = document.getElementById('ia-description');
    if (iaDesc) iaDesc.value = snap.description || '';
    const iaCreator = document.getElementById('ia-creator');
    if (iaCreator) iaCreator.value = snap.creator || '';
    const dY = document.getElementById('ia-date-y');
    const dM = document.getElementById('ia-date-m');
    const dD = document.getElementById('ia-date-d');
    if (dY) dY.value = snap.dateY || '';
    if (dM) dM.value = snap.dateM || '';
    if (dD) dD.value = snap.dateD || '';
    const iaSubj = document.getElementById('ia-subject');
    if (iaSubj) iaSubj.value = snap.subject || '';
    const iaLic = document.getElementById('ia-license');
    if (iaLic) iaLic.value = snap.license || '';
    const iaCol = document.getElementById('ia-collection');
    if (iaCol) iaCol.value = snap.collection || 'opensource_movies';
    const iaMed = document.getElementById('ia-mediatype');
    if (iaMed) iaMed.value = snap.mediatype || '';
    const iaLang = document.getElementById('ia-language');
    if (iaLang) iaLang.value = snap.language || '';
    // ia-noderive is deliberately not touched here: it keeps the user's choice across resets and tab switches.

    idModifiedByUser = !!snap.idModifiedByUser;
    titleModifiedByUser = !!snap.titleModifiedByUser;
    collectionModifiedByUser = !!snap.collectionModifiedByUser;

    const errEl = document.getElementById('ia-upload-form-error');
    if (errEl) errEl.classList.add('hidden');
  }

  function resetUploadFields() { applyFieldSnapshot(blankFieldSnapshot()); }

  if (resetSubmit) {
    resetSubmit.addEventListener('click', () => {
      resetUploadFields();
      const tab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
      if (tab) tab.snapshot = blankFieldSnapshot();
      resetModal.style.display = 'none';
    });
  }

  // ── Copy Info / Paste Info: every field as JSON on the clipboard, so a draft survives an outage or restart ──
  const INFO_TAG = 'nyx-dlp-ia-info';
  function flashBtn(btn, text) {
    // icon-only buttons: show the result as the tooltip and a check/cross in place of the icon for a moment
    if (!btn.dataset.icon) { btn.dataset.icon = btn.innerHTML; btn.dataset.tip = btn.title; }
    const ok = /ed!$/.test(text);
    btn.title = text;
    btn.innerHTML = ok
      ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'
      : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    clearTimeout(btn._flash);
    btn._flash = setTimeout(() => { btn.innerHTML = btn.dataset.icon; btn.title = btn.dataset.tip; }, 1800);
  }
  document.getElementById('ia-copy-info')?.addEventListener('click', async (e) => {
    const snap = captureFieldSnapshot();
    snap.noDerive = !!document.getElementById('ia-noderive')?.checked;
    snap.resumable = document.getElementById('ia-resumable')?.checked !== false;
    snap.skipExisting = document.getElementById('ia-skip-existing')?.checked !== false;
    try {
      await navigator.clipboard.writeText(JSON.stringify({ tag: INFO_TAG, version: 1, fields: snap }, null, 2));
      flashBtn(e.currentTarget, 'Copied!');
    } catch (err) {
      flashBtn(e.currentTarget, 'Copy failed');
    }
  });
  // Paste Info opens a box the user pastes into on purpose, rather than silently reading the clipboard
  const pasteModal = document.getElementById('ia-paste-modal');
  const pasteText = document.getElementById('ia-paste-text');
  const pasteErr = document.getElementById('ia-paste-error');
  const closePaste = () => { pasteModal.style.display = 'none'; };
  document.getElementById('ia-paste-info')?.addEventListener('click', () => {
    pasteText.value = '';
    pasteErr.style.display = 'none';
    pasteModal.style.display = 'flex';
    pasteText.focus();
  });
  document.getElementById('ia-paste-cancel')?.addEventListener('click', closePaste);
  pasteModal?.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePaste(); });
  document.getElementById('ia-paste-submit')?.addEventListener('click', () => {
    let data = null;
    try { data = JSON.parse(pasteText.value); } catch (err) { }
    if (!data || data.tag !== INFO_TAG || !data.fields) {
      pasteErr.textContent = 'That is not info copied with the Copy Info button. Copy it again and paste it here.';
      pasteErr.style.display = 'block';
      return;
    }
    const f = data.fields;
    applyFieldSnapshot({ ...f, idModifiedByUser: !!f.identifier, titleModifiedByUser: !!f.title, collectionModifiedByUser: !!f.collection });
    const nd = document.getElementById('ia-noderive');
    if (nd && typeof f.noDerive === 'boolean') { nd.checked = f.noDerive; nd.dispatchEvent(new Event('change', { bubbles: true })); }
    const rs = document.getElementById('ia-resumable');
    if (rs && typeof f.resumable === 'boolean') { rs.checked = f.resumable; rs.dispatchEvent(new Event('change', { bubbles: true })); }
    const se = document.getElementById('ia-skip-existing');
    if (se && typeof f.skipExisting === 'boolean') { se.checked = f.skipExisting; se.dispatchEvent(new Event('change', { bubbles: true })); }
    document.getElementById('ia-upload-fields')?.dispatchEvent(new Event('input', { bubbles: true }));
    closePaste();
    flashBtn(document.getElementById('ia-paste-info'), 'Pasted!');
  });

  // Date Auto-Focus Logic
  const dateY = document.getElementById('ia-date-y');
  const dateM = document.getElementById('ia-date-m');
  const dateD = document.getElementById('ia-date-d');

  if (dateY && dateM && dateD) {
    dateY.addEventListener('input', () => {
      dateY.value = dateY.value.replace(/[^0-9]/g, '');
      if (dateY.value.length === 4) dateM.focus();
    });
    dateM.addEventListener('input', () => {
      dateM.value = dateM.value.replace(/[^0-9]/g, '');
      if (dateM.value !== '') {
        let val = parseInt(dateM.value, 10);
        if (val > 12) dateM.value = '12';
        if (dateM.value === '00') dateM.value = '01';
      }
      if (dateM.value.length === 2) dateD.focus();
    });
    dateD.addEventListener('input', () => {
      dateD.value = dateD.value.replace(/[^0-9]/g, '');
      if (dateD.value !== '') {
        let val = parseInt(dateD.value, 10);
        if (val > 31) dateD.value = '31';
        if (dateD.value === '00') dateD.value = '01';
      }
    });
    dateM.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && dateM.value.length === 0) dateY.focus();
    });
    dateD.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && dateD.value.length === 0) dateM.focus();
    });
  }

  // Auto-populate Title and Collection from File Selection
  const iaFiles = document.getElementById('ia-files');
  const iaCollection = document.getElementById('ia-collection');

  if (iaCollection) {
    iaCollection.addEventListener('change', (e) => {
      if (e.isTrusted) {
        collectionModifiedByUser = true;
      }
    });
  }

  if (iaTitle && iaFiles) {
    iaTitle.addEventListener('input', (e) => {
      if (e.isTrusted) {
        titleModifiedByUser = e.target.value.length > 0;
      }
    });
    
    // Sortable list logic
    const updateSortableList = (container, listId) => {
      const items = Array.from(container.querySelectorAll('.sortable-item'));
      if (items.length > 0) {
        const firstFile = items[0].dataset.path;
        if (firstFile && listId === 'ia-files') {
          // auto populate logic for upload form
          const filenameWithExt = firstFile.split(/[/\\]/).pop();
          const lastDot = filenameWithExt.lastIndexOf('.');
          const filename = lastDot > 0 ? filenameWithExt.substring(0, lastDot) : filenameWithExt;
          const ext = lastDot > 0 ? filenameWithExt.substring(lastDot + 1).toLowerCase() : '';
          
          if (!titleModifiedByUser && iaTitle) {
            iaTitle.value = filename;
            iaTitle.dispatchEvent(new Event('input', { bubbles: true }));
          }

          if (!idModifiedByUser && iaIdUp) {
            iaIdUp.value = normalizeIdentifier(filename);
            iaIdUp.dispatchEvent(new Event('input', { bubbles: true }));
            iaIdUp.dispatchEvent(new Event('change', { bubbles: true }));
            updateCharCount(iaIdUp, iaIdUpCount);
          }

          if (iaCollection && !collectionModifiedByUser) {
            const videoExts = ['mp4', 'mkv', 'avi', 'mov', 'webm', 'ts', 'flv'];
            const audioExts = ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac'];
            
            if (videoExts.includes(ext)) {
              iaCollection.value = 'opensource_movies';
            } else if (audioExts.includes(ext)) {
              iaCollection.value = 'opensource_audio';
            } else {
              iaCollection.value = 'opensource_media';
            }
            iaCollection.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
      } else if (listId === 'ia-files') {
        if (iaTitle) {
          iaTitle.value = '';
          titleModifiedByUser = false;
          iaTitle.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (iaIdUp) {
          iaIdUp.value = '';
          idModifiedByUser = false;
          iaIdUp.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
    };

    iaFiles.addEventListener('change', () => updateSortableList(iaFiles, 'ia-files'));
    
    const iaEditFiles = document.getElementById('ia-edit-files');
    if (iaEditFiles) {
      iaEditFiles.addEventListener('change', () => updateSortableList(iaEditFiles, 'ia-edit-files'));
    }
  }

  const uploadStop = document.getElementById('ia-upload-stop');
  const downloadStop = document.getElementById('ia-download-stop');

  const stopHandler = () => {
    if (currentPid) window.api.stopScript(currentPid);
    else stopPending = true;
  };
  downloadStop?.addEventListener('click', stopHandler);
  uploadStop?.addEventListener('click', () => {
    const tab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
    if (tab && tab.status === 'waiting') { dequeueTab(tab); return; }
    if (!tab || tab.status !== 'running') return;
    // pid may not have arrived from main.js yet — stop as soon as it does.
    if (tab.pid) window.api.stopScript(tab.pid);
    else tab._stopRequested = true;
  });
  const editStop = document.getElementById('ia-edit-stop');
  editStop?.addEventListener('click', stopHandler);

  // IA Auth Modals
  const configBtn = document.getElementById('ia-config-btn');
  const loginModal = document.getElementById('ia-login-modal');
  const connectedModal = document.getElementById('ia-connected-modal');
  const unlinkModal = document.getElementById('ia-unlink-modal');
  
  configBtn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    unlinkModal.style.display = 'flex';
  });

  document.getElementById('ia-unlink-cancel').addEventListener('click', () => {
    unlinkModal.style.display = 'none';
  });

  document.getElementById('ia-unlink-submit').addEventListener('click', async () => {
    const btn = document.getElementById('ia-unlink-submit');
    btn.disabled = true;
    btn.innerText = 'Unlinking...';
    await window.api.runIaUnlink();
    unlinkModal.style.display = 'none';
    btn.disabled = false;
    btn.innerText = 'Unlink';
    configBtn.innerText = 'Login to IA';
    configBtn.classList.remove('btn-success');
    configBtn.classList.add('btn-ghost');
    appendLog(log, '✔ Internet Archive account unlinked.', 'success');
  });
  
  const emailInput = document.getElementById('ia-auth-email');
  const passwordInput = document.getElementById('ia-auth-password');
  const authError = document.getElementById('ia-auth-error');
  const submitBtn = document.getElementById('ia-auth-submit');
  
  let connectedTimeout = null;

  configBtn.addEventListener('click', async () => {
    configBtn.disabled = true;
    configBtn.innerText = 'Checking...';
    
    const autoIa = getSetting('dep-auto-ia');
    const isAuth = await window.api.checkIaAuth(autoIa);
    
    configBtn.disabled = false;
    configBtn.innerText = isAuth ? 'Logged into IA' : 'Login to IA';
    if (isAuth) {
      configBtn.classList.remove('btn-ghost');
      configBtn.classList.add('btn-success');
    } else {
      configBtn.classList.remove('btn-success');
      configBtn.classList.add('btn-ghost');
    }

    if (isAuth) {
      connectedModal.style.display = 'flex';
      if (connectedTimeout) clearTimeout(connectedTimeout);
      connectedTimeout = setTimeout(() => {
        connectedModal.style.display = 'none';
      }, 10000);
    } else {
      authError.style.display = 'none';
      loginModal.style.display = 'flex';
    }
  });

  document.getElementById('ia-auth-cancel').addEventListener('click', () => {
    loginModal.style.display = 'none';
  });

  document.getElementById('ia-connected-close').addEventListener('click', () => {
    connectedModal.style.display = 'none';
    if (connectedTimeout) clearTimeout(connectedTimeout);
  });

  submitBtn.addEventListener('click', async () => {
    const email = emailInput.value.trim();
    const password = passwordInput.value;
    
    if (!email || !password) {
      authError.innerText = 'Please enter both email and password.';
      authError.style.display = 'block';
      return;
    }

    authError.style.display = 'none';
    submitBtn.disabled = true;
    submitBtn.innerText = 'Authenticating...';

    const autoIa = getSetting('dep-auto-ia');
    const result = await window.api.runIaConfigure(email, password, autoIa);

    submitBtn.disabled = false;
    submitBtn.innerText = 'Login';

    if (result.success) {
      loginModal.style.display = 'none';
      passwordInput.value = ''; // clear password for security
      configBtn.innerText = 'Logged into IA';
      configBtn.classList.remove('btn-ghost');
      configBtn.classList.add('btn-success');
      appendLog(log, '✔ Successfully authenticated with Internet Archive.', 'success');
    } else {
      authError.innerText = result.error || 'Authentication failed.';
      authError.style.display = 'block';
    }
  });

  // Pause / Resume for the downloader (the process is suspended, aria2c picks up where it left off).
  const dlPauseBtn = document.getElementById('ia-download-pause');
  const dlPauseIcon = dlPauseBtn ? dlPauseBtn.innerHTML : '';
  const dlResumeIcon = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><polygon points="5 3 19 12 5 21 5 3" fill="currentColor"/></svg> Resume';
  let dlPaused = false;
  function resetDownloadPause() {
    dlPaused = false;
    if (!dlPauseBtn) return;
    dlPauseBtn.innerHTML = dlPauseIcon;
    dlPauseBtn.classList.remove('paused');
  }
  dlPauseBtn?.addEventListener('click', () => {
    if (!currentPid) return;
    if (!dlPaused) {
      dlPaused = true;
      window.api.pauseScript(currentPid);
      dlPauseBtn.innerHTML = dlResumeIcon;
      dlPauseBtn.classList.add('paused');
      appendLog(log, '⏸ Paused.', 'info');
    } else {
      resetDownloadPause();
      window.api.resumeScript(currentPid);
      appendLog(log, '▶ Resumed.', 'info');
    }
  });

  function setupRun(runBtn, stopBtn, handlerName, apiCall, buildOpts, pauseBtn) {
    runBtn.addEventListener('click', async () => {
      const opts = await buildOpts();
      if (!opts) return; // Validation failed

      clearLog(log);
      appendLog(log, `▶ Starting ${handlerName}...`, 'info');
      appendLog(log, '', 'stdout');
      markBodyStart(log);

      currentPid = null; stopPending = false;
      runBtn.classList.add('hidden');
      stopBtn.classList.remove('hidden');
      if (pauseBtn) { resetDownloadPause(); pauseBtn.classList.remove('hidden'); }
      incRunning('Internet Archive');

      apiCall(opts);
    });
  }

  if (window.api && window.api.onIaOutput) {
    window.api.onIaOutput((data) => {
      // Upload tabs are tagged with jobId (= tab id) by main.js (see prepareRunner)
      // so several concurrent uploads sharing the single 'ia-output' channel can
      // be routed back to their own tab/log instead of clobbering one shared log.
      if (data.jobId) {
        const tab = uploadTabs.get(data.jobId);
        if (!tab) return; // tab was closed client-side; ignore stray late events
        if (data.type === 'pid') {
          tab.pid = data.pid;
          if (tab._stopRequested) window.api.stopScript(tab.pid);
          return;
        }
        handleOutput(tab.log, data, (code) => onTabExit(tab, code));
        return;
      }
      if (data.type === 'pid') {
        currentPid = data.pid;
        if (stopPending) { stopPending = false; window.api.stopScript(data.pid); }
        return;
      }
      handleOutput(log, data, () => {
        document.querySelectorAll('#ia-edit-run, #ia-download-run').forEach(b => b.classList.remove('hidden'));
        document.querySelectorAll('#ia-edit-stop, #ia-download-stop').forEach(b => b.classList.add('hidden'));
        dlPauseBtn?.classList.add('hidden');
        resetDownloadPause();
        currentPid = null; stopPending = false;
        decRunning('Internet Archive');
      });
    });
  }

  // ── Upload tabs (browser-tab style concurrent uploads) ───────────────────
  const jobTabsEl = document.getElementById('ia-job-tabs');
  const jobHostEl = document.getElementById('ia-upload-terminal-host');
  const uploadRunBtn = document.getElementById('ia-upload-run');

  function tabStatusLabel(status) {
    return { draft: 'New', waiting: 'Waiting in queue', running: 'Running', done: 'Done', error: 'Failed', stopped: 'Stopped' }[status] || status;
  }

  function updateTabChipUI(tab) {
    if (!tab.tabEl) return;
    tab.tabEl.className = 'ia-job-tab status-' + tab.status + (tab.id === selectedTabId ? ' active' : '');
    tab.tabEl.title = `${tab.label} — ${tabStatusLabel(tab.status)}`;
    refreshQueueMenu();
  }

  // Run/Stop toggle by hidden class exactly like every other tool's action row —
  // Stop only appears while the selected tab is actually running.
  function updateSelectedTabControls() {
    const tab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
    const isRunning = !!tab && (tab.status === 'running' || tab.status === 'waiting');
    if (uploadRunBtn) uploadRunBtn.classList.toggle('hidden', isRunning);
    if (uploadStop) uploadStop.classList.toggle('hidden', !isRunning);
    const warn = document.getElementById('ia-edit-warning');
    if (warn) warn.classList.add('hidden'); // re-shown only if the user edits after it started/queued
  }

  // Edits made after Upload was pressed can't reach the upload (its options were captured then).
  document.getElementById('ia-upload-fields')?.addEventListener('input', showStaleEditWarning);
  document.getElementById('ia-upload-fields')?.addEventListener('change', showStaleEditWarning);
  function showStaleEditWarning() {
    const tab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
    const warn = document.getElementById('ia-edit-warning');
    if (!tab || !warn || (tab.status !== 'running' && tab.status !== 'waiting')) return;
    warn.textContent = tab.status === 'waiting'
      ? '⚠ This upload is already queued — changes made now will not be included. Press Stop to take it out of the queue, edit, then queue it again.'
      : '⚠ This upload has already started — changes made now will not be included.';
    warn.classList.remove('hidden');
  }

  // Switches which tab's form + output log is shown (both stay visible, like
  // every other tool's panel — only which tab's data fills them changes).
  function updateKindBadge(tab) {
    const el = document.getElementById('ia-tab-kind');
    if (!el) return;
    el.textContent = tab.kind === 'queued' ? 'Queued' : tab.kind === 'concurrent' ? 'Concurrent' : '';
    el.classList.toggle('hidden', !tab.kind);
  }

  function selectTab(tabId) {
    const tab = uploadTabs.get(tabId);
    if (!tab) return;
    if (selectedTabId && selectedTabId !== tabId) {
      const prev = uploadTabs.get(selectedTabId);
      if (prev) prev.snapshot = captureFieldSnapshot();
    }
    const reselect = selectedTabId === tabId;
    selectedTabId = tabId;
    for (const t of uploadTabs.values()) {
      t.tabEl?.classList.toggle('active', t.id === tabId);
      t.viewEl?.classList.toggle('active', t.id === tabId);
    }
    // Re-selecting the current tab: fields on screen are already current; a stored snapshot would be stale.
    if (!reselect) applyFieldSnapshot(tab.snapshot || blankFieldSnapshot());
    updateKindBadge(tab);
    activateLogView(tab.log);
    updateSelectedTabControls();
    updateIaTerminalVisibility();
  }

  // ── Recently closed tabs (Ctrl+Shift+T). In memory only, so it is gone when the app closes. ──
  const closedTabs = []; // oldest first, newest last
  const MAX_CLOSED_TABS = 25;

  function rememberClosedTab(tab) {
    const snapshot = tab.id === selectedTabId ? captureFieldSnapshot() : (tab.snapshot || blankFieldSnapshot());
    const hasInfo = snapshot.files.length || snapshot.identifier || snapshot.title || snapshot.description || snapshot.subject;
    if (!hasInfo) return; // nothing worth restoring
    closedTabs.push({ kind: tab.kind, snapshot, label: snapshot.identifier || snapshot.title || 'New Upload' });
    if (closedTabs.length > MAX_CLOSED_TABS) closedTabs.shift();
  }

  function reopenClosedTab(index = closedTabs.length - 1) {
    const entry = closedTabs[index];
    if (!entry) return false;
    closedTabs.splice(index, 1);
    const tab = createTab(entry.kind);
    tab.snapshot = entry.snapshot;
    tab.label = entry.label;
    tab.tabEl.querySelector('.ia-job-label').textContent = entry.label;
    selectTab(tab.id);
    refreshQueueMenu();
    return true;
  }

  // Closing a tab that is uploading is destructive, so ask first (middle-click and the ✕ both land here).
  const closeRunModal = document.getElementById('ia-close-running-modal');
  let closeRunPendingId = null;
  function hideCloseRunModal() {
    if (closeRunModal) closeRunModal.style.display = 'none';
    closeRunPendingId = null;
  }
  function requestCloseTab(tabId) {
    const tab = uploadTabs.get(tabId);
    if (!tab) return;
    if (tab.status !== 'running' || !closeRunModal) { closeTab(tabId); return; }
    closeRunPendingId = tabId;
    document.getElementById('ia-close-running-name').textContent = tab.label;
    closeRunModal.style.display = 'flex';
    document.getElementById('ia-close-running-cancel').focus();
  }
  document.getElementById('ia-close-running-cancel')?.addEventListener('click', hideCloseRunModal);
  closeRunModal?.addEventListener('click', (e) => { if (e.target === closeRunModal) hideCloseRunModal(); });
  document.getElementById('ia-close-running-submit')?.addEventListener('click', () => {
    const tab = uploadTabs.get(closeRunPendingId);
    hideCloseRunModal();
    if (!tab || tab.status !== 'running') { if (tab) closeTab(tab.id); return; }
    tab._closeAfterStop = true; // closed as soon as the process reports it has stopped
    if (tab.pid) window.api.stopScript(tab.pid);
    else tab._stopRequested = true;
  });

  // Ctrl+Shift+T reopens the most recently closed upload tab with its form filled back in.
  document.addEventListener('keydown', (e) => {
    if (closeRunModal && closeRunModal.style.display !== 'none' && e.key === 'Escape') { hideCloseRunModal(); return; }
    if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.key.toLowerCase() !== 't') return;
    if (!document.getElementById('tab-ia')?.classList.contains('active') || currentMode !== 'upload') return;
    e.preventDefault();
    reopenClosedTab();
  });

  function closeTab(tabId) {
    const tab = uploadTabs.get(tabId);
    if (!tab) return;
    if (tab.status === 'waiting') dequeueTab(tab);
    if (tab.status === 'running') {
      // Stop it first — closing a running upload's tab must not orphan the process.
      tab._closeAfterStop = true;
      if (tab.pid) window.api.stopScript(tab.pid);
      else tab._stopRequested = true;
      return;
    }
    rememberClosedTab(tab);
    tab.tabEl?.remove();
    tab.viewEl?.remove();
    uploadTabs.delete(tabId);
    if (uploadTabs.size === 0) {
      selectTab(createTab().id);
    } else if (selectedTabId === tabId) {
      selectTab([...uploadTabs.keys()].pop());
    } else {
      updateIaTerminalVisibility();
    }
  }

  function createTab(kind) {
    const id = 'ia-tab-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    const tabEl = document.createElement('div');
    tabEl.className = 'ia-job-tab status-draft';
    tabEl.innerHTML = `<span class="ia-job-dot"></span><span class="ia-job-kind"></span><span class="ia-job-label"></span><span class="ia-job-close" title="Close tab">✕</span>`;
    tabEl.querySelector('.ia-job-label').textContent = 'New Upload';
    tabEl.querySelector('.ia-job-kind').textContent = kind === 'queued' ? 'Q' : kind === 'concurrent' ? 'C' : '';
    if (!kind) tabEl.querySelector('.ia-job-kind').remove();
    tabEl.addEventListener('click', (e) => {
      if (e.target.closest('.ia-job-close')) return;
      selectTab(id);
    });
    tabEl.querySelector('.ia-job-close').addEventListener('click', (e) => {
      e.stopPropagation();
      requestCloseTab(id);
    });
    // Middle-click closes the tab (and keeps Windows from starting its autoscroll cursor).
    tabEl.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    tabEl.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      requestCloseTab(id);
    });
    jobTabsEl.appendChild(tabEl);

    // The output console is created up front and stays visible the whole time
    // this tab exists — same as every other tool's log panel — it's just empty
    // until you click Upload.
    const logId = 'ia-log-' + id;
    const viewEl = document.createElement('div');
    viewEl.className = 'terminal-wrap ia-job-view';
    viewEl.innerHTML = `
      <div class="terminal-container">
        <div class="terminal-header">
          <div style="display: flex; align-items: center; gap: 12px;">
            <span class="terminal-title">Output</span>
            <div class="terminal-actions">
              <button class="btn-term-action btn-term-scroll" title="Follow log" data-terminal="${logId}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M19 12l-7 7-7-7"/></svg>
              </button>
              <button class="btn-term-action btn-term-copy" title="Copy output" data-terminal="${logId}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
            </div>
          </div>
          <div class="terminal-dots"><span></span><span></span><span></span></div>
        </div>
        <div class="terminal-body" id="${logId}" data-log-el="true" data-ia-tool="1"></div>
      </div>`;
    jobHostEl.appendChild(viewEl);

    const tab = { id, kind, status: 'draft', label: 'New Upload', tabEl, viewEl, log: viewEl.querySelector('.terminal-body'), pid: null, opts: null, snapshot: blankFieldSnapshot(), _stopRequested: false };
    uploadTabs.set(id, tab);
    updateIaTerminalVisibility();
    return tab;
  }

  // "+" next to Target File(s) — like a browser's new-tab button. Always opens a
  // new tab, even over an empty draft, so you can fill several back and forth.
  document.getElementById('ia-add-concurrent-upload').addEventListener('click', () => {
    selectTab(createTab('concurrent').id);
  });

  function startTab(tab, opts) {
    tab.status = 'running';
    tab.opts = opts;
    tab.label = opts.identifier || (opts.files[0] || '').split(/[\\/]/).pop() || 'Upload';
    tab.tabEl.querySelector('.ia-job-label').textContent = tab.label;
    updateTabChipUI(tab);
    clearLog(tab.log); // re-running an already-used tab starts its console fresh

    // Record to history right as the upload starts (matches prior single-upload behavior)
    const downloadName = opts.title || (opts.files.length > 0 ? opts.files[0].split(/[\\/]/).pop() : opts.identifier);
    const historyEntry = {
      id: tab.id,
      date: new Date().toISOString(),
      tool: 'Internet Archive',
      subTool: 'upload',
      name: downloadName,
      source: opts.identifier ? `archive.org/details/${opts.identifier}` : `${opts.files.length} File(s)`,
      output: `https://archive.org/details/${opts.identifier}`,
      status: 'running',
      uploadData: { ...opts }
    };
    tab.log._currentIaJob = historyEntry;
    if (window.api && window.api.addHistory && (!window.shouldRecordHistory || window.shouldRecordHistory(historyEntry))) {
      window.api.addHistory(historyEntry).then(() => {
        if (window._refreshHistory) window._refreshHistory();
      });
    }

    if (activeUploadCount === 0) incRunning('Internet Archive');
    activeUploadCount++;

    appendLog(tab.log, '▶ Starting IA Upload...', 'info');
    appendLog(tab.log, '', 'stdout');
    markBodyStart(tab.log);

    window.api.runIaUpload({ ...opts, jobId: tab.id });

    // Refresh the view now that this (selected) tab has left the draft state.
    if (tab.id === selectedTabId) selectTab(tab.id);
  }

  function onTabExit(tab, code) {
    tab.status = code === 0 ? 'done' : (code === null ? 'stopped' : 'error');
    updateTabChipUI(tab);
    activeUploadCount = Math.max(0, activeUploadCount - 1);
    if (activeUploadCount === 0) decRunning('Internet Archive');
    if (tab.id === selectedTabId) updateSelectedTabControls();
    const closeNow = tab._closeAfterStop;
    if (tab === queueRunningTab) {
      queueRunningTab = null;
      if (queueOrder.length > 0) {
        queueNextAt = Date.now() + QUEUE_GAP_MS;
        appendLog(tab.log, `⏳ Next queued upload starts in ${QUEUE_GAP_MS / 1000}s.`, 'info');
        queueTimer = setTimeout(() => { queueTimer = null; queueNextAt = 0; startNextQueued(); }, QUEUE_GAP_MS);
      }
    }
    refreshQueueMenu();
    if (closeNow) closeTab(tab.id);
  }

  function startNextQueued() {
    if (queueRunningTab || queueTimer) return;
    const tab = uploadTabs.get(queueOrder.shift());
    if (!tab) { if (queueOrder.length) startNextQueued(); return; }
    queueRunningTab = tab;
    warnIfIdentifierAlreadyExists(tab.opts.identifier, tab.id);
    startTab(tab, tab.opts);
  }

  function dequeueTab(tab) {
    queueOrder = queueOrder.filter(id => id !== tab.id);
    tab.status = 'draft';
    tab.opts = null;
    tab.label = 'New Upload';
    tab.tabEl.querySelector('.ia-job-label').textContent = tab.label;
    updateTabChipUI(tab);
    if (tab.id === selectedTabId) updateSelectedTabControls();
  }

  function moveQueued(id, delta) {
    const i = queueOrder.indexOf(id), j = i + delta;
    if (i < 0 || j < 0 || j >= queueOrder.length) return;
    [queueOrder[i], queueOrder[j]] = [queueOrder[j], queueOrder[i]];
    refreshQueueMenu();
  }

  // ── Queue / concurrent manager menu (button at the left of the tab strip) ──
  const queueMenuBtn = document.getElementById('ia-queue-menu-btn');
  const queueMenuEl = document.getElementById('ia-queue-menu');
  let queueMenuTick = null;

  function refreshQueueMenu() {
    if (!queueMenuEl || queueMenuEl.classList.contains('hidden')) return;
    queueMenuEl.textContent = '';
    const note = (text) => {
      const el = document.createElement('div');
      el.className = 'ia-qm-note';
      el.textContent = text;
      queueMenuEl.appendChild(el);
    };
    const section = (title) => {
      const h = document.createElement('div');
      h.className = 'ia-qm-title';
      h.textContent = title;
      queueMenuEl.appendChild(h);
    };
    const row = (tab, label, controls) => {
      const el = document.createElement('div');
      el.className = 'ia-qm-row';
      const name = document.createElement('span');
      name.className = 'ia-qm-name';
      name.textContent = label;
      name.title = tab.label;
      name.addEventListener('click', () => { selectTab(tab.id); });
      el.appendChild(name);
      for (const [text, title, fn] of controls) {
        const b = document.createElement('button');
        b.className = 'ia-qm-btn';
        b.textContent = text;
        b.title = title;
        b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
        el.appendChild(b);
      }
      queueMenuEl.appendChild(el);
    };
    const stopTab = (tab) => () => {
      if (tab.pid) window.api.stopScript(tab.pid); else tab._stopRequested = true;
    };

    section('Queue');
    if (queueRunningTab) row(queueRunningTab, `▶ ${queueRunningTab.label}`, [['■', 'Stop', stopTab(queueRunningTab)]]);
    if (queueTimer) note(`Next starts in ${Math.max(0, Math.ceil((queueNextAt - Date.now()) / 1000))}s`);
    queueOrder.forEach((id, i) => {
      const tab = uploadTabs.get(id);
      if (!tab) return;
      row(tab, `${i + 1}. ${tab.label}`, [
        ['▲', 'Move up', () => moveQueued(id, -1)],
        ['▼', 'Move down', () => moveQueued(id, 1)],
        ['✕', 'Remove from queue', () => dequeueTab(tab)],
      ]);
    });
    if (!queueRunningTab && queueOrder.length === 0) note('No queued items. Press Upload to IA on a queued tab to add it.');

    if (closedTabs.length) {
      section('Recently closed (Ctrl+Shift+T)');
      for (let i = closedTabs.length - 1; i >= 0; i--) {
        const entry = closedTabs[i];
        const el = document.createElement('div');
        el.className = 'ia-qm-row';
        const name = document.createElement('span');
        name.className = 'ia-qm-name';
        name.textContent = `${entry.kind === 'queued' ? 'Q ' : entry.kind === 'concurrent' ? 'C ' : ''}${entry.label}`;
        name.title = entry.label;
        name.addEventListener('click', () => reopenClosedTab(i));
        const btn = document.createElement('button');
        btn.className = 'ia-qm-btn';
        btn.textContent = '↺';
        btn.title = 'Reopen';
        btn.addEventListener('click', (e) => { e.stopPropagation(); reopenClosedTab(i); });
        el.append(name, btn);
        queueMenuEl.appendChild(el);
      }
      const clear = document.createElement('button');
      clear.className = 'ia-qm-btn';
      clear.style.margin = '4px';
      clear.textContent = 'Clear recently closed';
      clear.addEventListener('click', (e) => { e.stopPropagation(); closedTabs.length = 0; refreshQueueMenu(); });
      queueMenuEl.appendChild(clear);
    }

    section('Concurrent');
    const conc = [...uploadTabs.values()].filter(t => t.kind === 'concurrent');
    if (conc.length === 0) note('No concurrent uploads.');
    for (const tab of conc) {
      row(tab, `${tab.label} — ${tabStatusLabel(tab.status)}`,
        tab.status === 'running' ? [['■', 'Stop', stopTab(tab)]] : [['✕', 'Close tab', () => closeTab(tab.id)]]);
    }
  }

  function toggleQueueMenu(open) {
    if (!queueMenuEl) return;
    queueMenuEl.classList.toggle('hidden', !open);
    clearInterval(queueMenuTick);
    queueMenuTick = null;
    if (open) {
      refreshQueueMenu();
      queueMenuTick = setInterval(refreshQueueMenu, 1000); // live countdown
    }
  }
  queueMenuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleQueueMenu(queueMenuEl.classList.contains('hidden'));
  });
  document.addEventListener('click', (e) => {
    if (queueMenuEl && !queueMenuEl.contains(e.target)) toggleQueueMenu(false);
  });

  // The initial tab, present from the start (mirrors the classic single-upload form).
  selectTab(createTab().id);
  updateIaTerminalVisibility();

  // Reads + validates the upload form as it currently stands. excludeTabId is the
  // tab about to be (re-)started — its own stale opts.identifier (from a prior
  // run) shouldn't trip the "already uploading" check against itself.
  function readAndValidateUploadOpts(excludeTabId) {
    const files = Array.from(document.getElementById('ia-files').querySelectorAll('.sortable-item')).map(el => el.dataset.path);
    const identifier = document.getElementById('ia-identifier-up').value.trim();
    const title = document.getElementById('ia-title').value.trim();
    const description = document.getElementById('ia-description').value.trim();
    const subject = document.getElementById('ia-subject').value.trim();
    const collection = document.getElementById('ia-collection').value;
    const creator = document.getElementById('ia-creator')?.value?.trim() || '';

    const y = document.getElementById('ia-date-y')?.value?.trim() || '';
    const m = document.getElementById('ia-date-m')?.value?.trim() || '';
    const d = document.getElementById('ia-date-d')?.value?.trim() || '';
    let date = '';
    if (y && m && d) date = `${y}-${m}-${d}`;
    else if (y && m) date = `${y}-${m}`;
    else if (y) date = y;

    const language = document.getElementById('ia-language')?.value?.trim() || '';
    const license = document.getElementById('ia-license')?.value?.trim() || '';
    const mediatype = document.getElementById('ia-mediatype')?.value || '';
    const noDerive = document.getElementById('ia-noderive')?.checked || false;
    const resumable = document.getElementById('ia-resumable')?.checked !== false;
    const skipExisting = document.getElementById('ia-skip-existing')?.checked !== false;

    const errEl = document.getElementById('ia-upload-form-error');
    const showError = (msg) => {
      if (errEl) {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
        errEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      return null;
    };
    if (errEl) errEl.classList.add('hidden');

    if (files.length === 0) return showError('⚠ Please select at least one file to upload.');
    if (!identifier) return showError('⚠ Please provide an identifier.');
    if (identifier.length < 5) return showError('⚠ Identifier must be at least 5 characters.');
    if (identifier.length > 100) return showError(`⚠ Identifier exceeds the 100-character maximum limit (${identifier.length}/100). Please shorten it before uploading.`);
    if (!description) return showError('⚠ Please provide a description.');
    if (!subject) return showError('⚠ Please provide subject tags.');
    for (const t of uploadTabs.values()) {
      if (t.id !== excludeTabId && t.status === 'running' && t.opts?.identifier === identifier) {
        return showError(`⚠ '${identifier}' is already uploading in another tab.`);
      }
    }

    const autoIa = getSetting('dep-auto-ia');
    // {date} / {title} / {identifier} placeholders (from Autofill sets) are filled in now, from the form as it stands.
    const todayStr = (() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; })();
    const resolveTokens = (s) => s.replace(/\{(date|title|identifier)\}/gi, (m, k) => ({ date: date || todayStr, title, identifier }[k.toLowerCase()]));
    return { files, identifier, title, description: resolveTokens(description), subject: resolveTokens(subject), collection, creator, date, language, license, mediatype, noDerive, resumable, skipExisting, autoIa };
  }

  function warnIfIdentifierAlreadyExists(identifier, targetTabId) {
    fetch(`https://archive.org/metadata/${identifier}`)
      .then(res => res.json())
      .then(data => {
        if (data && data.metadata) {
          const t = uploadTabs.get(targetTabId);
          if (t && t.log) appendLog(t.log, `⚠ Identifier '${identifier}' already exists. If you do not own it, the upload will fail with Access Denied.`, 'warning');
        }
      })
      .catch(() => {}); // Ignore if fetch fails
  }

  // Picked files whose name the item already uses for something else. Folders are not looked into.
  async function namesToReplace(opts) {
    try {
      const res = await fetch(`https://archive.org/metadata/${encodeURIComponent(opts.identifier)}`, { signal: AbortSignal.timeout(8000) });
      const remote = new Map(((await res.json()).files || []).map((f) => [f.name, Number(f.size)]));
      if (!remote.size) return [];
      const stats = (await window.api.getFileStats(opts.files)) || {};
      return opts.files
        .map((f) => ({ name: f.split(/[\\/]/).pop(), st: stats[f] }))
        // same size is taken as the same file when those get skipped anyway
        .filter(({ name, st }) => remote.has(name) && st?.isFile && !(opts.skipExisting && remote.get(name) === st.size))
        .map(({ name }) => name);
    } catch (_) { return []; } // can't tell: don't block the upload
  }

  // One check at a time: keeps press order, and there is only one confirm box.
  let replaceChecks = Promise.resolve();
  uploadRunBtn.addEventListener('click', () => {
    const tab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
    if (!tab || tab.checking || tab.status === 'running' || tab.status === 'waiting') return;
    const opts = readAndValidateUploadOpts(tab.id);
    if (!opts) return;
    tab.checking = true;
    replaceChecks = replaceChecks.then(() => checkThenUpload(tab, opts))
      .catch((e) => console.error(e))
      .finally(() => { tab.checking = false; });
  });

  async function checkThenUpload(tab, opts) {
    const names = await namesToReplace(opts);
    const shown = names.slice(0, 8).join(', ') + (names.length > 8 ? ` and ${names.length - 8} more` : '');
    if (names.length && !await nyxConfirm({ title: 'Replace files on archive.org?', message: `${opts.identifier} already has: ${shown}. Uploading replaces them.`, confirmText: 'Replace', danger: true })) return;
    if (!uploadTabs.has(tab.id) || tab.status === 'running' || tab.status === 'waiting') return;
    if (tab.kind === 'queued') {
      // Join the queue in press order; it starts when the one(s) ahead are done.
      tab.opts = opts;
      tab.status = 'waiting';
      tab.label = opts.identifier || (opts.files[0] || '').split(/[\\/]/).pop() || 'Upload';
      tab.tabEl.querySelector('.ia-job-label').textContent = tab.label;
      queueOrder.push(tab.id);
      clearLog(tab.log);
      appendLog(tab.log, `⏳ Queued (position ${queueOrder.length + (queueRunningTab ? 1 : 0)}). Starts after the previous upload finishes plus ${QUEUE_GAP_MS / 1000}s.`, 'info');
      updateTabChipUI(tab);
      updateSelectedTabControls();
      startNextQueued();
      return;
    }
    warnIfIdentifierAlreadyExists(opts.identifier, tab.id);
    startTab(tab, opts);
  }

  // "Add to Queue" — starts the CURRENT form's data as a brand-new tab running
  // in the background, without touching or switching away from the tab you're
  // looking at. Handy for firing off several similar uploads back to back:
  // tweak one field, click, tweak again, click, etc.
  document.getElementById('ia-upload-add-queue').addEventListener('click', () => {
    selectTab(createTab('queued').id);
  });

  // ── Autofill: named sets of upload fields (creator, tags, description with its exact spacing…) ──
  // Stored in localStorage on this machine. Values are saved exactly as typed — never trimmed.
  const AF_KEY = 'nyx-ia-autofill';
  const AF_FIELDS = [
    { key: 'identifier', label: 'Identifier', perUpload: true },
    { key: 'title', label: 'Title', perUpload: true },
    { key: 'description', label: 'Description' },
    { key: 'subject', label: 'Subject tags' },
    { key: 'collection', label: 'Collection' },
    { key: 'creator', label: 'Creator' },
    { key: 'date', label: 'Date', perUpload: true },
    { key: 'language', label: 'Language' },
    { key: 'license', label: 'License' },
    { key: 'mediatype', label: 'Media type' },
  ];
  const afModal = document.getElementById('ia-autofill-modal');
  const afList = document.getElementById('ia-autofill-list');
  const afListView = document.getElementById('ia-autofill-list-view');
  const afSaveView = document.getElementById('ia-autofill-save-view');
  const afName = document.getElementById('ia-autofill-name');
  const afNameNote = document.getElementById('ia-autofill-name-note');
  const afFieldsEl = document.getElementById('ia-autofill-fields');

  const afSearch = document.getElementById('ia-autofill-search');
  afSearch?.addEventListener('input', () => renderAutofillList());

  function loadAutofill() {
    try {
      const v = JSON.parse(localStorage.getItem(AF_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (_) { return []; }
  }
  function storeAutofill(list) {
    try { localStorage.setItem(AF_KEY, JSON.stringify(list)); return true; } catch (_) { return false; }
  }
  function afDateText(d) { return d ? [d.y, d.m, d.d].filter(Boolean).join('-') : ''; }
  function afValueText(key, v) { return key === 'date' ? afDateText(v) : String(v == null ? '' : v); }

  // What the form holds right now, as autofill values.
  function currentAutofillValues() {
    const s = captureFieldSnapshot();
    return {
      identifier: s.identifier, title: s.title, description: s.description, subject: s.subject,
      collection: s.collection, creator: s.creator,
      date: (s.dateY || s.dateM || s.dateD) ? { y: s.dateY, m: s.dateM, d: s.dateD } : null,
      language: s.language, license: s.license, mediatype: s.mediatype,
    };
  }

  const afTokensView = document.getElementById('ia-autofill-tokens-view');
  const afStatus = document.getElementById('ia-autofill-status');
  function showAutofillView(view) {
    afListView.style.display = view === 'list' ? 'flex' : 'none';
    afSaveView.style.display = view === 'save' ? 'flex' : 'none';
    if (afTokensView) afTokensView.style.display = view === 'tokens' ? 'flex' : 'none';
    if (view === 'list' && afStatus) afStatus.textContent = '';
  }

  // {word} placeholders other than the three filled in at upload time are asked for when a set is used.
  const AF_LIVE_TOKENS = ['date', 'title', 'identifier'];
  const afTokenRe = () => /\{([A-Za-z0-9_ -]{1,30})\}/g;
  const afStrings = (fields) => Object.values(fields).filter(v => typeof v === 'string');
  function afCustomTokens(fields) {
    const found = [];
    afStrings(fields).forEach((s) => {
      for (const m of s.matchAll(afTokenRe())) {
        if (!AF_LIVE_TOKENS.includes(m[1].toLowerCase()) && !found.includes(m[1])) found.push(m[1]);
      }
    });
    return found;
  }
  function afSubstitute(fields, values) {
    const out = {};
    Object.entries(fields).forEach(([k, v]) => {
      out[k] = typeof v === 'string' ? v.replace(afTokenRe(), (m, name) => (values[name] ? values[name] : m)) : v;
    });
    return out;
  }
  let afPendingSet = null;
  function useAutofillSet(preset) {
    const tokens = afCustomTokens(preset.fields);
    if (tokens.length === 0) { applyAutofill(preset.fields); closeAutofill(); return; }
    afPendingSet = preset;
    const box = document.getElementById('ia-autofill-token-inputs');
    box.textContent = '';
    tokens.forEach((name) => {
      const row = document.createElement('label');
      row.className = 'ia-af-field';
      row.style.cursor = 'default';
      const body = document.createElement('div');
      body.className = 'ia-af-field-body';
      const lab = document.createElement('div');
      lab.className = 'ia-af-field-label';
      lab.textContent = '{' + name + '}';
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'form-input';
      input.dataset.token = name;
      input.style.marginTop = '6px';
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyAutofillTokens(); } });
      body.append(lab, input);
      row.appendChild(body);
      box.appendChild(row);
    });
    showAutofillView('tokens');
    box.querySelector('input')?.focus();
  }
  function applyAutofillTokens() {
    if (!afPendingSet) return;
    const values = {};
    document.querySelectorAll('#ia-autofill-token-inputs input').forEach((i) => { values[i.dataset.token] = i.value; });
    const fields = afSubstitute(afPendingSet.fields, values);
    afPendingSet = null;
    applyAutofill(fields);
    closeAutofill();
  }

  // ── Export / import of saved sets ──
  function afSanitizePreset(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !raw.name.trim() || !raw.fields || typeof raw.fields !== 'object') return null;
    const fields = {};
    AF_FIELDS.forEach((f) => {
      const v = raw.fields[f.key];
      if (v === undefined || v === null) return;
      if (f.key === 'date') {
        if (typeof v === 'object') fields.date = { y: String(v.y || ''), m: String(v.m || ''), d: String(v.d || '') };
      } else if (typeof v === 'string') {
        fields[f.key] = v.slice(0, 50000);
      }
    });
    if (Object.keys(fields).length === 0) return null;
    return { name: raw.name.trim().slice(0, 80), fields };
  }
  async function exportAutofill() {
    const presets = loadAutofill();
    if (presets.length === 0) { afStatus.textContent = 'Nothing to export yet.'; return; }
    const content = JSON.stringify({ nyxAutofill: 1, exportedAt: new Date().toISOString(), presets }, null, 2);
    const where = window.api && window.api.saveTextFile
      ? await window.api.saveTextFile({ defaultName: 'nyx-autofill.json', content, filters: [{ name: 'JSON', extensions: ['json'] }] })
      : null;
    afStatus.textContent = where ? `Exported ${presets.length} set${presets.length === 1 ? '' : 's'}.` : '';
  }
  function importAutofillText(text) {
    let data;
    try { data = JSON.parse(text); } catch (_) { afStatus.textContent = 'That file is not valid JSON.'; return; }
    const incoming = (Array.isArray(data) ? data : (data && Array.isArray(data.presets) ? data.presets : [])).map(afSanitizePreset).filter(Boolean);
    if (incoming.length === 0) { afStatus.textContent = 'No autofill sets found in that file.'; return; }
    const list = loadAutofill();
    let replaced = 0;
    incoming.forEach((p) => {
      const existing = list.find(x => x.name.toLowerCase() === p.name.toLowerCase());
      if (existing) { existing.name = p.name; existing.fields = p.fields; existing.savedAt = new Date().toISOString(); replaced++; }
      else list.unshift({ id: 'af-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), name: p.name, fields: p.fields, savedAt: new Date().toISOString() });
    });
    storeAutofill(list);
    renderAutofillList();
    afStatus.textContent = `Imported ${incoming.length} set${incoming.length === 1 ? '' : 's'}${replaced ? ` (${replaced} replaced)` : ''}.`;
  }

  function renderAutofillList() {
    afList.textContent = '';
    const all = loadAutofill();
    const q = (afSearch?.value || '').trim().toLowerCase();
    const presets = all.filter(p => !q || [p.name, ...AF_FIELDS.filter(f => f.key in p.fields).map(f => afValueText(f.key, p.fields[f.key]))].some(t => t.toLowerCase().includes(q)));
    if (presets.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ia-af-empty';
      empty.textContent = all.length ? 'No saved set matches your search.' : 'Nothing saved yet. Fill in the form the way you want it, then choose “Save current form…”.';
      afList.appendChild(empty);
      return;
    }
    presets.forEach((p) => {
      const item = document.createElement('div');
      item.className = 'ia-af-item';
      item.tabIndex = 0;
      const head = document.createElement('div');
      head.className = 'ia-af-item-head';
      const name = document.createElement('span');
      name.className = 'ia-af-item-name';
      name.textContent = p.name;
      name.title = p.name;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'ia-af-del';
      del.textContent = 'Delete';
      let armed = null;
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!del.classList.contains('confirm')) {
          del.classList.add('confirm');
          del.textContent = 'Delete?';
          armed = setTimeout(() => { del.classList.remove('confirm'); del.textContent = 'Delete'; }, 3000);
          return;
        }
        clearTimeout(armed);
        storeAutofill(loadAutofill().filter(x => x.id !== p.id));
        renderAutofillList();
      });
      head.append(name, del);
      item.appendChild(head);

      const chips = document.createElement('div');
      chips.className = 'ia-af-item-chips';
      AF_FIELDS.filter(f => f.key in p.fields).forEach((f) => {
        const c = document.createElement('span');
        c.className = 'ia-af-chip';
        c.textContent = f.label;
        chips.appendChild(c);
      });
      item.appendChild(chips);

      const previewKey = ['description', 'subject', 'creator', 'title'].find(k => k in p.fields && afValueText(k, p.fields[k]).trim());
      if (previewKey) {
        const pre = document.createElement('div');
        pre.className = 'ia-af-preview';
        pre.textContent = afValueText(previewKey, p.fields[previewKey]);
        item.appendChild(pre);
      }
      const use = () => useAutofillSet(p);
      item.addEventListener('click', use);
      item.addEventListener('keydown', (e) => { if (e.key === 'Enter') use(); });
      afList.appendChild(item);
    });
  }

  function openAutofill() {
    if (!afModal) return;
    if (afSearch) afSearch.value = '';
    renderAutofillList();
    showAutofillView('list');
    afModal.style.display = 'flex';
  }
  function closeAutofill() { if (afModal) afModal.style.display = 'none'; }

  function openAutofillSave() {
    const values = currentAutofillValues();
    afName.value = '';
    afFieldsEl.textContent = '';
    const rows = AF_FIELDS.filter(f => afValueText(f.key, values[f.key]).trim() !== '');
    rows.forEach((f) => {
      const row = document.createElement('label');
      row.className = 'ia-af-field';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.key = f.key;
      cb.checked = !f.perUpload; // identifier, title and date normally change every upload
      const body = document.createElement('div');
      body.className = 'ia-af-field-body';
      const lab = document.createElement('div');
      lab.className = 'ia-af-field-label';
      lab.textContent = f.label;
      if (f.perUpload) {
        const tag = document.createElement('span');
        tag.className = 'ia-af-field-tag';
        tag.textContent = 'usually different each upload';
        lab.appendChild(tag);
      }
      const pre = document.createElement('div');
      pre.className = 'ia-af-preview';
      pre.textContent = afValueText(f.key, values[f.key]);
      body.append(lab, pre);
      row.append(cb, body);
      afFieldsEl.appendChild(row);
    });
    if (rows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ia-af-empty';
      empty.textContent = 'The form is empty — fill in the fields you want to reuse first.';
      afFieldsEl.appendChild(empty);
    }
    updateAutofillSaveState();
    showAutofillView('save');
    afName.focus();
  }

  function updateAutofillSaveState() {
    const name = afName.value.trim();
    const exists = loadAutofill().find(p => p.name.toLowerCase() === name.toLowerCase());
    afNameNote.textContent = name && exists ? `“${exists.name}” already exists — saving will replace it.` : '';
    const any = afFieldsEl.querySelectorAll('input[type="checkbox"]').length > 0;
    document.getElementById('ia-autofill-save-confirm').disabled = !name || !any;
  }

  function saveAutofill() {
    const name = afName.value.trim();
    if (!name) return;
    const values = currentAutofillValues();
    const fields = {};
    afFieldsEl.querySelectorAll('input[type="checkbox"]:checked').forEach((cb) => { fields[cb.dataset.key] = values[cb.dataset.key]; });
    if (Object.keys(fields).length === 0) { afNameNote.textContent = 'Tick at least one field to save.'; return; }
    const list = loadAutofill();
    const existing = list.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (existing) { existing.name = name; existing.fields = fields; existing.savedAt = new Date().toISOString(); }
    else list.unshift({ id: 'af-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), name, fields, savedAt: new Date().toISOString() });
    if (!storeAutofill(list)) { afNameNote.textContent = 'Could not save (browser storage is unavailable).'; return; }
    renderAutofillList();
    showAutofillView('list');
  }

  // Writes the saved fields into the upload form; fields the set does not contain are left alone.
  function applyAutofill(fields) {
    let tab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
    // A tab that is uploading (or queued) is locked to what it was started with — fill a fresh tab instead.
    if (!tab || tab.status === 'running' || tab.status === 'waiting') {
      tab = createTab(tab && tab.kind);
      selectTab(tab.id);
    }
    const setField = (el, value, evt) => {
      if (!el) return;
      el.value = value == null ? '' : value;
      el.dispatchEvent(new Event(evt || 'input', { bubbles: true }));
    };
    if ('identifier' in fields && iaIdUp) {
      setField(iaIdUp, fields.identifier);
      idModifiedByUser = true;
      updateCharCount(iaIdUp, iaIdUpCount);
    }
    if ('title' in fields && iaTitle) { setField(iaTitle, fields.title); titleModifiedByUser = true; }
    if ('description' in fields) setField(document.getElementById('ia-description'), fields.description);
    if ('subject' in fields) setField(document.getElementById('ia-subject'), fields.subject);
    if ('collection' in fields && iaCollection) { setField(iaCollection, fields.collection, 'change'); collectionModifiedByUser = true; }
    if ('creator' in fields) setField(document.getElementById('ia-creator'), fields.creator);
    if ('date' in fields && dateY && dateM && dateD) {
      const d = fields.date || {};
      dateY.value = d.y || ''; dateM.value = d.m || ''; dateD.value = d.d || '';
    }
    if ('language' in fields) setField(document.getElementById('ia-language'), fields.language, 'change');
    if ('license' in fields) setField(document.getElementById('ia-license'), fields.license);
    if ('mediatype' in fields) setField(document.getElementById('ia-mediatype'), fields.mediatype, 'change');

    // The advanced fields live in a collapsible section — open it so the user can see what changed.
    if (['creator', 'date', 'language', 'license', 'mediatype'].some(k => k in fields)) {
      const advBody = document.getElementById('ia-adv');
      const advToggle = document.querySelector('.form-adv-toggle[data-adv="ia-adv"]');
      if (advBody && !advBody.classList.contains('open')) {
        advBody.classList.add('open');
        if (advToggle) advToggle.setAttribute('aria-expanded', 'true');
      }
    }
  }

  document.getElementById('ia-autofill-btn')?.addEventListener('click', openAutofill);
  document.getElementById('ia-autofill-close')?.addEventListener('click', closeAutofill);
  document.getElementById('ia-autofill-save-new')?.addEventListener('click', openAutofillSave);
  document.getElementById('ia-autofill-back')?.addEventListener('click', () => showAutofillView('list'));
  document.getElementById('ia-autofill-save-confirm')?.addEventListener('click', saveAutofill);
  document.getElementById('ia-autofill-export')?.addEventListener('click', exportAutofill);
  const afImportFile = document.getElementById('ia-autofill-import-file');
  document.getElementById('ia-autofill-import')?.addEventListener('click', () => afImportFile && afImportFile.click());
  afImportFile?.addEventListener('change', () => {
    const file = afImportFile.files && afImportFile.files[0];
    afImportFile.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => importAutofillText(String(reader.result || ''));
    reader.onerror = () => { afStatus.textContent = 'Could not read that file.'; };
    reader.readAsText(file);
  });
  document.getElementById('ia-autofill-tokens-back')?.addEventListener('click', () => { afPendingSet = null; showAutofillView('list'); });
  document.getElementById('ia-autofill-tokens-apply')?.addEventListener('click', applyAutofillTokens);
  afName?.addEventListener('input', updateAutofillSaveState);
  afName?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveAutofill(); } });
  afModal?.addEventListener('click', (e) => { if (e.target === afModal) closeAutofill(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && afModal && afModal.style.display !== 'none') {
      if (afSaveView.style.display !== 'none' || (afTokensView && afTokensView.style.display !== 'none')) showAutofillView('list'); else closeAutofill();
    }
  });

  window.fillIaUploadForm = function (data) {
    if (!data) return;

    // Switch tab to IA
    const iaNavBtn = document.querySelector('.nav-item[data-tab="ia"]');
    if (iaNavBtn) iaNavBtn.click();

    // Switch mode to Upload
    const uploadModeBtn = document.querySelector('#ia-mode-toggle .segment[data-mode="upload"]');
    if (uploadModeBtn) uploadModeBtn.click();

    // The form is only live/visible while a draft (not-yet-started) tab is selected —
    // open one if the currently selected tab has already started or finished.
    const activeTab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
    if (!activeTab || activeTab.status !== 'draft') selectTab(createTab().id);

    // Fill primary metadata
    if (iaIdUp) {
      iaIdUp.value = data.identifier || '';
      idModifiedByUser = true;
      iaIdUp.dispatchEvent(new Event('input', { bubbles: true }));
      updateCharCount(iaIdUp, iaIdUpCount);
    }

    if (iaTitle) {
      iaTitle.value = data.title || '';
      titleModifiedByUser = true;
      iaTitle.dispatchEvent(new Event('input', { bubbles: true }));
    }

    const descEl = document.getElementById('ia-description');
    if (descEl) {
      descEl.value = data.description || '';
      descEl.dispatchEvent(new Event('input', { bubbles: true }));
    }

    const subjEl = document.getElementById('ia-subject');
    if (subjEl) {
      subjEl.value = data.subject || '';
      subjEl.dispatchEvent(new Event('input', { bubbles: true }));
    }

    if (iaCollection) {
      iaCollection.value = data.collection || 'opensource_movies';
      collectionModifiedByUser = true;
      iaCollection.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Advanced options
    const creatorEl = document.getElementById('ia-creator');
    if (creatorEl) {
      creatorEl.value = data.creator || '';
      creatorEl.dispatchEvent(new Event('input', { bubbles: true }));
    }

    if (dateY && dateM && dateD) {
      if (data.date) {
        const parts = data.date.split('-');
        dateY.value = parts[0] || '';
        dateM.value = parts[1] || '';
        dateD.value = parts[2] || '';
      } else {
        dateY.value = data.dateY || '';
        dateM.value = data.dateM || '';
        dateD.value = data.dateD || '';
      }
    }

    const langEl = document.getElementById('ia-language');
    if (langEl) {
      langEl.value = data.language || '';
      langEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const licEl = document.getElementById('ia-license');
    if (licEl) {
      licEl.value = data.license || '';
      licEl.dispatchEvent(new Event('input', { bubbles: true }));
    }

    const mediaEl = document.getElementById('ia-mediatype');
    if (mediaEl) {
      mediaEl.value = data.mediatype || '';
      mediaEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const noDeriveEl = document.getElementById('ia-noderive');
    if (noDeriveEl) {
      noDeriveEl.checked = !!data.noDerive;
      noDeriveEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Populate file list
    if (iaFiles) {
      iaFiles.innerHTML = '';
      if (Array.isArray(data.files) && data.files.length > 0) {
        data.files.forEach(fp => {
          if (window.addSortableItem) {
            window.addSortableItem(iaFiles, fp);
          }
        });
      } else {
        iaFiles.innerHTML = '<div class="sortable-empty-state">No files selected. Use the browse button to add files.</div>';
      }
    }

    // Open advanced accordion if any advanced option has a value
    const hasAdv = !!(data.creator || data.date || data.dateY || data.language || data.license || data.mediatype || data.noDerive);
    const advBody = document.getElementById('ia-adv');
    const advToggle = document.querySelector('.form-adv-toggle[data-adv="ia-adv"]');
    if (hasAdv && advBody && !advBody.classList.contains('open')) {
      advBody.classList.add('open');
      if (advToggle) advToggle.setAttribute('aria-expanded', 'true');
    }

    // Visual feedback (flash highlight)
    [iaIdUp, iaTitle, descEl, subjEl].forEach(el => {
      if (el) {
        el.classList.add('flash-highlight');
        setTimeout(() => el.classList.remove('flash-highlight'), 1200);
      }
    });
  };

  // Queue Builder Logic
  const addActionBtn = document.getElementById('ia-edit-add-action');
  const queueList = document.getElementById('ia-edit-queue-list');
  const actionSelect = document.getElementById('ia-edit-action');
  const keyGroup = document.getElementById('ia-edit-key-group');
  const valueGroup = document.getElementById('ia-edit-value-group');
  const filesGroup = document.getElementById('ia-edit-files-group');
  
  const keyInput = document.getElementById('ia-edit-key');
  const valInput = document.getElementById('ia-edit-value');
  const filesList = document.getElementById('ia-edit-files');
  
  let queuedEdits = [];

  const updateQueueUI = () => {
    queueList.innerHTML = '';
    if (queuedEdits.length === 0) {
      queueList.innerHTML = '<div class="ia-edit-queue-empty">No actions queued. Add actions above.</div>';
      return;
    }
    
    queuedEdits.forEach((edit, index) => {
      const pill = document.createElement('div');
      pill.className = 'ia-edit-pill';
      
      let actionText = '';
      let contentText = '';
      
      if (edit.action === 'upload') {
        actionText = '📁 Upload';
        contentText = `${edit.files.length} file(s)`;
      } else {
        const actionLabels = {
          'modify': '✎ Modify',
          'append': '+ Append',
          'append-list': '▤ Add Tag',
          'remove': '✖ Remove'
        };
        actionText = actionLabels[edit.action] || edit.action;
        contentText = edit.action === 'remove' ? edit.key : `${edit.key}: "${edit.val}"`;
      }
      
      pill.innerHTML = `
        <span class="ia-edit-pill-action">${actionText}</span>
        <span class="ia-edit-pill-content">${contentText}</span>
        <button class="ia-edit-pill-remove" title="Remove action">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
            <path d="M18 6L6 18M6 6l12 12"></path>
          </svg>
        </button>
      `;
      
      pill.querySelector('.ia-edit-pill-remove').addEventListener('click', (e) => {
        e.preventDefault();
        queuedEdits.splice(index, 1);
        updateQueueUI();
      });
      
      queueList.appendChild(pill);
    });
  };

  actionSelect.addEventListener('change', () => {
    if (actionSelect.value === 'upload') {
      keyGroup.style.display = 'none';
      valueGroup.style.display = 'none';
      filesGroup.style.display = '';
    } else {
      keyGroup.style.display = '';
      valueGroup.style.display = '';
      filesGroup.style.display = 'none';
    }
  });

  filesList.addEventListener('change', () => {
    const items = Array.from(filesList.querySelectorAll('.sortable-item'));
    if (items.length === 0) {
      filesList.innerHTML = '<div class="sortable-empty-state">No files selected. Use the browse button to add files.</div>';
    }
  });

  addActionBtn.addEventListener('click', (e) => {
    e.preventDefault();
    const action = actionSelect.value;
    
    if (action === 'upload') {
      const files = Array.from(filesList.querySelectorAll('.sortable-item')).map(el => el.dataset.path);
      if (files.length === 0) {
        appendLog(log, '⚠ Please select at least one file before adding to queue.', 'warning');
        return;
      }
      queuedEdits.push({ action, files });
      filesList.innerHTML = '<div class="sortable-empty-state">No files selected. Use the browse button to add files.</div>';
    } else {
      const key = keyInput.value.trim();
      const val = valInput.value.trim();
      
      if (!key) {
        appendLog(log, '⚠ Please provide a metadata key.', 'warning');
        return;
      }
      queuedEdits.push({ action, key, val });
      keyInput.value = '';
      valInput.value = '';
    }
    
    updateQueueUI();
  });

  const editResetBtn = document.getElementById('ia-edit-reset');
  if (editResetBtn) {
    editResetBtn.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById('ia-identifier-edit').value = '';
      updateCharCount(iaIdEdit, iaIdEditCount);
      keyInput.value = '';
      valInput.value = '';
      filesList.innerHTML = '<div class="sortable-empty-state">No files selected. Use the browse button to add files.</div>';
      queuedEdits = [];
      updateQueueUI();
    });
  }

  // Edit Logic
  setupRun(
    document.getElementById('ia-edit-run'),
    editStop,
    'IA Edit Metadata',
    window.api.runIaEdit,
    () => {
      const identifier = document.getElementById('ia-identifier-edit').value.trim();
      if (!identifier) { appendLog(log, '⚠ Please provide an identifier.', 'error'); return null; }

      if (queuedEdits.length === 0) { 
        appendLog(log, '⚠ Please add at least one edit action to the queue.', 'error'); 
        return null; 
      }
      
      const autoIa = getSetting('dep-auto-ia');
      const historyEntry = {
        id: 'ia-edit-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        date: new Date().toISOString(),
        tool: 'Internet Archive',
        subTool: 'edit',
        name: identifier,
        source: `archive.org/details/${identifier}`,
        output: `${queuedEdits.length} Action(s)`,
        status: 'running'
      };
      log._currentIaJob = historyEntry;
      if (window.api && window.api.addHistory && (!window.shouldRecordHistory || window.shouldRecordHistory(historyEntry))) {
        window.api.addHistory(historyEntry).then(() => {
          if (window._refreshHistory) window._refreshHistory();
        });
      }
      return { identifier, actions: queuedEdits, autoIa };
    }
  );

  // Accepts a bare identifier or any archive.org link:
  //   .../details/<id>, .../download/<id>, .../download/<id>/<file or folder/>, embed/stream/metadata links.
  // Returns { identifier, files, glob } or null. A trailing "/" after a folder path downloads that folder.
  function parseIaLink(input) {
    let text = String(input || '').trim();
    if (!text) return null;
    const idOk = (s) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s);
    if (!/^(https?:\/\/|(www\.)?archive\.org\/)/i.test(text)) {
      return idOk(text) ? { identifier: text, files: [], glob: '' } : null;
    }
    let url;
    try { url = new URL(/^https?:/i.test(text) ? text : 'https://' + text); } catch (_) { return null; }
    if (!/(^|\.)archive\.org$/i.test(url.hostname)) return null;
    const segs = url.pathname.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch (_) { return s; } });
    if (!['details', 'download', 'embed', 'stream', 'metadata', 'compress'].includes(segs[0] || '')) return null;
    const identifier = segs[1];
    if (!identifier || !idOk(identifier)) return null;
    const rest = segs.slice(2);
    if (rest.length === 0 || !['details', 'download'].includes(segs[0])) return { identifier, files: [], glob: '' };
    const path = rest.join('/');
    return url.pathname.endsWith('/')
      ? { identifier, files: [], glob: path + '/*' }
      : { identifier, files: [path], glob: '' };
  }
  window.parseIaLink = parseIaLink;
  window.getIaQueuedCount = () => queueOrder.length; // read by main.js for the exit confirmation

  // Files/folders dropped on the Internet Archive tool (see renderer/dnd.js).
  window.nyxIaDropFiles = (paths) => {
    if (currentMode !== 'upload' || !paths.length) return false;
    let tab = selectedTabId ? uploadTabs.get(selectedTabId) : null;
    // A tab that is uploading (or queued) is locked to what it was started with — use a fresh tab.
    if (!tab || tab.status === 'running' || tab.status === 'waiting') { tab = createTab(tab && tab.kind); selectTab(tab.id); }
    const list = document.getElementById('ia-files');
    paths.forEach(p => window.addSortableItem(list, p));
    return true;
  };

  // Download Logic
  setupRun(
    document.getElementById('ia-download-run'),
    downloadStop,
    'IA Download',
    window.api.runIaDownload,
    () => {
      const raw = document.getElementById('ia-identifier-down').value.trim();
      const outputDir = document.getElementById('ia-output').value.trim();

      if (!raw) { appendLog(log, '⚠ Please provide an identifier or archive.org link to download.', 'error'); return null; }
      const parsed = parseIaLink(raw);
      if (!parsed) { appendLog(log, '⚠ Could not read that as an identifier or archive.org details/download link.', 'error'); return null; }
      const { identifier, files, glob } = parsed;
      if (identifier.length < 5 || identifier.length > 100) { appendLog(log, '⚠ Identifier must be between 5 and 100 characters.', 'error'); return null; }
      if (!outputDir) { appendLog(log, '⚠ Please specify an output directory.', 'error'); return null; }

      const autoIa = getSetting('dep-auto-ia');
      const historyEntry = {
        id: 'ia-dl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        date: new Date().toISOString(),
        tool: 'Internet Archive',
        subTool: 'download',
        name: identifier,
        source: `archive.org/details/${identifier}`,
        output: outputDir,
        status: 'running'
      };
      log._currentIaJob = historyEntry;
      if (window.api && window.api.addHistory && (!window.shouldRecordHistory || window.shouldRecordHistory(historyEntry))) {
        window.api.addHistory(historyEntry).then(() => {
          if (window._refreshHistory) window._refreshHistory();
        });
      }
      const target = files[0] || glob;
      if (target) appendLog(log, `Downloading ${files.length ? 'file' : 'folder'}: ${target}`, 'info');
      return { identifier, files, glob, outputDir, autoIa, useAria2: getSetting('ia-use-aria2c'), autoAria2: getSetting('dep-auto-aria2c') };
    },
    dlPauseBtn
  );

  const iaDownInput = document.getElementById('ia-identifier-down');
  if (iaDownInput) {
    iaDownInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('ia-download-run')?.click();
      }
    });
  }

  // Check IA auth on load
  setTimeout(async () => {
    try {
      const autoIa = getSetting('dep-auto-ia');
      const isAuth = await window.api.checkIaAuth(autoIa);
      if (isAuth) {
        configBtn.innerText = 'Logged into IA';
        configBtn.classList.remove('btn-ghost');
        configBtn.classList.add('btn-success');
      }
    } catch (err) {
      console.error('Failed to check IA auth on load', err);
    }
  }, 500);

})();
