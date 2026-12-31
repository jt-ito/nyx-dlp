/* ── Settings ─────────────────────────────────────────────── */
const SETTINGS_MAP = {
  'show-tool-livestream': { navTab: 'livestream' },
  'show-tool-ytdlp': { navTab: 'ytdlp' },
  'show-tool-batch': { navTab: 'batch' },
  'show-tool-m3u8': { navTab: 'm3u8' },
  'show-tool-gallery': { navTab: 'gallery' },
  'show-tool-splitter': { navTab: 'splitter' },
  'show-tool-duplicates': { navTab: 'duplicates' },
  'duplicates-keep-first': {},
  'show-tool-concatenator': { navTab: 'concatenator' },
  'show-tool-merger': { navTab: 'merger' },
  'show-tool-encoder': { navTab: 'encoder' },
  'show-tool-ia': { navTab: 'ia' },
  'show-ls-quality': { el: 'ls-quality-group' },
  'show-yd-format': { el: 'yd-format-group' },
  'show-yd-client': { el: 'yd-client-group' },
  'show-yd-concurrent': { el: 'yd-concurrent-group' },
  'show-batch-concurrent': { el: 'batch-concurrent-group' },
  'show-batch-format': { el: 'batch-format-group' },
  'show-batch-client': { el: 'batch-client-group' },
  'show-batch-rest': { el: 'batch-rest-group' },
  'show-batch-skip-live': { el: 'batch-skip-live-group' },
  'show-concat-format': { el: 'concat-format-group' },
  'show-m3-encode': { el: 'm3-encode-group' },
  'm3-quality-discovery': { el: 'm3-discovery-wrap' },
  'detect-fragment-manifests': {},
  'show-gdl-filetypes': { el: 'gdl-filetypes-group' },
  'show-gdl-meta': { el: 'gdl-meta-group' },
  'show-ls-client': { el: 'ls-client-group' },
  'show-ls-engine': { el: 'ls-engine-group' },
  'show-ls-duration': { el: 'ls-duration-group' },
  'show-ls-live-edge': { el: 'ls-live-edge-group' },
  'show-ls-low-latency': { el: 'ls-low-latency-group' },
  'show-ls-twitch-token': { el: 'ls-twitch-token-group' },
  'show-ls-proxy': { el: 'ls-proxy-group' },
  'ls-sync-fix': {},
  'ls-twitch-codecs': {},
  'dep-use-bgutil': { el: 'dep-bgutil-port-group' },
  'dep-use-bgutil-external': { el: 'dep-bgutil-url-group' },
  'show-disk-space': { custom: 'disk-space' },
  'minimize-to-tray': { custom: 'tray' },
  'run-on-startup': { custom: 'startup' },
  'start-minimized': { custom: 'start-minimized' },
  'auto-update': { custom: 'auto-update' },
  'show-update-popup': { custom: 'show-update-popup' },
  'discord-bot-enable': { custom: 'discord-bot' },
  'remote-access': { custom: 'remote-access' },
  'ntf-storage': { el: 'ntf-storage-group' },
  'save-history': { custom: 'save-history' },
  'history-exclude-ytdlp': {},
  'history-exclude-batch': {},
  'history-exclude-livestream': {},
  'history-exclude-m3u8': {},
  'history-exclude-gallery': {},
  'history-exclude-splitter': {},
  'history-exclude-concatenator': {},
  'history-exclude-merger': {},
  'history-exclude-encoder': {},
  'history-exclude-ia': {},
};
const SETTINGS_DEFAULTS = {
  'show-tool-livestream': true,
  'show-tool-ytdlp': true,
  'show-tool-batch': true,
  'show-tool-m3u8': true,
  'show-tool-gallery': true,
  'show-tool-splitter': true,
  'show-tool-duplicates': true,
  'duplicates-keep-first': false,
  'show-tool-concatenator': true,
  'show-tool-merger': true,
  'show-tool-encoder': true,
  'show-tool-ia': true,
  'show-ls-quality': true,
  'show-yd-format': true,
  'show-yd-client': true,
  'show-yd-concurrent': true,
  'show-batch-concurrent': true,
  'show-batch-format': true,
  'show-batch-client': true,
  'show-batch-rest': true,
  'show-batch-skip-live': true,
  'show-concat-format': true,
  'show-m3-encode': true,
  'm3-quality-discovery': false,
  'detect-fragment-manifests': false,
  'show-gdl-filetypes': true,
  'show-gdl-meta': true,
  'show-ls-client': true,
  'show-ls-engine': true,
  'show-ls-duration': true,
  'show-ls-live-edge': true,
  'show-ls-low-latency': true,
  'show-ls-twitch-token': true,
  'show-ls-proxy': true,
  'ls-sync-fix': true,
  'ls-twitch-codecs': true,
  'dep-use-bgutil': true,
  'dep-use-bgutil-external': false,
  'dep-use-deno': true,
  'dep-install-gdl': true,
  'dep-auto-update-tools': true,
  'show-disk-space': false,
  'minimize-to-tray': false,
  'run-on-startup': false,
  'start-minimized': false,
  'auto-update': false,
  'show-update-popup': true,
  'discord-bot-enable': false,
  'remote-access': false,
  'ntf-storage': true,
  'save-history': true,
  'history-exclude-ytdlp': false,
  'history-exclude-batch': false,
  'history-exclude-livestream': false,
  'history-exclude-m3u8': false,
  'history-exclude-gallery': false,
  'history-exclude-splitter': false,
  'history-exclude-concatenator': false,
  'history-exclude-merger': false,
  'history-exclude-encoder': false,
  'history-exclude-ia': false,
};

function getSetting(key) {
  const stored = localStorage.getItem('setting:' + key);
  if (stored === null) return SETTINGS_DEFAULTS[key] !== false;
  return stored === 'true';
}

// Shared by every tool that passes --extractor-args to yt-dlp for PO Tokens.
// Concurrent Fragments field -> a whole number 1..32, or null when blank/invalid (then yt-dlp's default / the site preset applies).
function parseConcurrent(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 32) : null;
}

// "Use my own bgutil server" always wins when on; otherwise falls back to the
// bundled server nyx-dlp manages itself (on its configured port) when that's on.
function getBgutilUrl() {
  if (getSetting('dep-use-bgutil-external')) {
    return (localStorage.getItem('field:dep-bgutil-url') || '').trim();
  }
  if (getSetting('dep-use-bgutil')) {
    const port = (localStorage.getItem('field:dep-bgutil-port') || '').trim() || '4416';
    return `http://127.0.0.1:${port}`;
  }
  return '';
}

function applySetting(key, value) {
  const cfg = SETTINGS_MAP[key];
  if (!cfg) return;
  if (cfg.navTab) {
    const navBtn = document.querySelector(`.nav-item[data-tab="${cfg.navTab}"]`);
    const tabPanel = document.getElementById('tab-' + cfg.navTab);
    if (navBtn) navBtn.style.display = value ? '' : 'none';
    if (tabPanel && !value && tabPanel.classList.contains('active')) {
      const first = document.querySelector('.nav-item[data-tab]:not([style*="none"])');
      if (first) first.click();
    }
  } else if (cfg.el) {
    const el = document.getElementById(cfg.el);
    if (el) {
      el.style.display = value ? '' : 'none';
      if (typeof el.disabled !== 'undefined') {
        el.disabled = !value;
      }
      if (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.tagName === 'BUTTON') {
        el.disabled = !value;
        if (!value && el.type === 'checkbox' && el.checked) {
          el.checked = false;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      const controls = el.querySelectorAll('input, select, textarea, button');
      controls.forEach(ctrl => {
        ctrl.disabled = !value;
        if (!value && ctrl.type === 'checkbox' && ctrl.checked) {
          ctrl.checked = false;
          ctrl.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
    }
  } else if (cfg.custom === 'disk-space') {
    // diskSpace is defined later in disk-space.js — called lazily, safe
    if (typeof diskSpace !== 'undefined') diskSpace.setEnabled(value);
  } else if (cfg.custom === 'tray') {
    if (window.api && window.api.setMinimizeToTray) {
      window.api.setMinimizeToTray(value);
    }
  } else if (cfg.custom === 'startup') {
    if (window.api && window.api.setRunOnStartup) {
      window.api.setRunOnStartup(value);
    }
    const isLinux = (navigator.platform && navigator.platform.toLowerCase().includes('linux')) ||
      (navigator.userAgent && navigator.userAgent.toLowerCase().includes('linux')) ||
      (typeof process !== 'undefined' && process.platform === 'linux');
    if (value && isLinux && typeof openLinuxServiceModal === 'function') {
      openLinuxServiceModal();
    }
  } else if (cfg.custom === 'start-minimized') {
    if (window.api && window.api.setStartMinimized) {
      window.api.setStartMinimized(value);
    }
  } else if (cfg.custom === 'auto-update') {
    if (window.api && window.api.setAutoUpdate) {
      window.api.setAutoUpdate(value);
    }
  } else if (cfg.custom === 'show-update-popup') {
    const banner = document.getElementById('update-notification-banner');
    if (!value && banner) banner.style.display = 'none';
  } else if (cfg.custom === 'discord-bot') {
    const configGroup = document.getElementById('discord-bot-config-group');
    if (configGroup) configGroup.style.display = value ? 'flex' : 'none';
    if (!value) {
      if (window.api && window.api.stopDiscordBot) window.api.stopDiscordBot();
    }
  } else if (cfg.custom === 'remote-access') {
    const portGroup = document.getElementById('remote-access-port-group');
    if (portGroup) portGroup.style.display = value ? 'flex' : 'none';

    if (value) {
      const portInput = document.getElementById('remote-access-port');
      const userInput = document.getElementById('remote-access-user');
      const passInput = document.getElementById('remote-access-pass');
      const pinInput = document.getElementById('remote-access-pin');

      const port = parseInt(portInput?.value) || 3000;
      const user = userInput?.value || 'admin';
      const pass = remotePassword();
      const pin = pinInput?.value || '';

      if (window.api && window.api.startRemoteServer) {
        window.api.startRemoteServer({ port, user, pass, pin });
      }
    } else {
      if (window.api && window.api.stopRemoteServer) window.api.stopRemoteServer();
    }
  } else if (cfg.custom === 'save-history') {
    const historyOptsGroup = document.getElementById('history-options-group');
    if (historyOptsGroup) {
      if (value) {
        historyOptsGroup.style.opacity = '1';
        historyOptsGroup.style.pointerEvents = 'auto';
        historyOptsGroup.querySelectorAll('input, select, button').forEach(el => el.disabled = false);
      } else {
        historyOptsGroup.style.opacity = '0.45';
        historyOptsGroup.style.pointerEvents = 'none';
        historyOptsGroup.querySelectorAll('input, select, button').forEach(el => el.disabled = true);
      }
    }
  }
}

// Ensure remote access reacts to changes
// ── Remote Web Access Controller ─────────────────────────────
const remotePortInput = document.getElementById('remote-access-port');
const remoteUserInput = document.getElementById('remote-access-user');
const remotePassInput = document.getElementById('remote-access-pass');
const remotePinInput = document.getElementById('remote-access-pin');
const remotePassToggle = document.getElementById('remote-access-pass-toggle');
const remotePinToggle = document.getElementById('remote-access-pin-toggle');
const remoteSaveBtn = document.getElementById('remote-access-save-btn');
const remoteResetBtn = document.getElementById('remote-access-reset-btn');
const remoteStatusMsg = document.getElementById('remote-access-status-msg');

// "secret" was the old default and anyone could guess it, so the desktop app makes a random one.
// A browser session never generates one: it would overwrite the password on the host.
function remotePassword() {
  let pass = remotePassInput?.value?.trim() || '';
  if (pass && pass !== 'secret') return pass;
  if (!window.api?.setMinimizeToTray) return '';
  pass = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
  if (remotePassInput) remotePassInput.value = pass;
  localStorage.setItem('remote-access-pass', pass);
  window.api.syncUiState?.({ id: 'remote-access-pass', type: 'text', value: pass });
  return pass;
}

function restartRemoteServer() {
  if (getSetting('remote-access')) {
    if (window.api && window.api.stopRemoteServer) window.api.stopRemoteServer();
    const port = parseInt(remotePortInput?.value) || 3000;
    const user = remoteUserInput?.value || 'admin';
    const pass = remotePassword();
    const pin = remotePinInput?.value || '';
    setTimeout(() => {
      if (window.api && window.api.startRemoteServer) window.api.startRemoteServer({ port, user, pass, pin });
    }, 200);
  }
}

if (remotePassToggle && remotePassInput) {
  remotePassToggle.addEventListener('click', () => {
    remotePassInput.type = remotePassInput.type === 'password' ? 'text' : 'password';
  });
}

if (remotePinToggle && remotePinInput) {
  remotePinToggle.addEventListener('click', () => {
    remotePinInput.type = remotePinInput.type === 'password' ? 'text' : 'password';
  });
}

if (remoteSaveBtn) {
  remoteSaveBtn.addEventListener('click', async () => {
    const port = parseInt(remotePortInput?.value) || (window.location && window.location.port ? parseInt(window.location.port) : 3000);
    const user = remoteUserInput?.value?.trim() || 'admin';
    const pass = remotePassword();
    const pin = remotePinInput?.value?.trim() || '';
    if (!pass) {
      if (remoteStatusMsg) remoteStatusMsg.textContent = 'Enter a password other than "secret".';
      return;
    }

    const prevPass = localStorage.getItem('remote-access-pass') || '';
    const prevPin = localStorage.getItem('remote-access-pin') || '';

    if ((pass !== prevPass || pin !== prevPin) && !(await nyxConfirm({ title: 'Save credentials?', message: 'Save updated Remote Web Access credentials?\nYou will use these credentials on your next login.', confirmText: 'Save' }))) {
      return;
    }

    localStorage.setItem('remote-access-port', String(port));
    localStorage.setItem('remote-access-user', user);
    localStorage.setItem('remote-access-pass', pass);
    localStorage.setItem('remote-access-pin', pin);

    if (window.api && window.api.syncUiState) {
      window.api.syncUiState({ id: 'remote-access-port', type: 'text', value: String(port) });
      window.api.syncUiState({ id: 'remote-access-user', type: 'text', value: user });
      window.api.syncUiState({ id: 'remote-access-pass', type: 'text', value: pass });
      window.api.syncUiState({ id: 'remote-access-pin', type: 'text', value: pin });
    }

    if (remoteStatusMsg) {
      remoteStatusMsg.innerHTML = `<span style="color:#10b981; font-weight:500;">✔ Credentials saved successfully!</span>`;
      setTimeout(() => {
        if (remoteStatusMsg) remoteStatusMsg.innerHTML = `<span style="color:var(--text-muted);">Credentials saved</span>`;
      }, 3000);
    }

    restartRemoteServer();
  });
}

if (remoteResetBtn) {
  remoteResetBtn.addEventListener('click', async () => {
    if (!(await nyxConfirm({ title: 'Reset credentials?', message: 'Reset the user name to admin, clear the PIN and make a new password?', confirmText: 'Reset', danger: true }))) {
      return;
    }
    if (remoteUserInput) remoteUserInput.value = 'admin';
    if (remotePassInput) remotePassInput.value = '';
    if (remotePinInput) remotePinInput.value = '';

    localStorage.setItem('remote-access-user', 'admin');
    localStorage.setItem('remote-access-pass', '');
    const newPass = remotePassword();
    localStorage.setItem('remote-access-pin', '');

    if (window.api && window.api.syncUiState) {
      window.api.syncUiState({ id: 'remote-access-user', type: 'text', value: 'admin' });
      window.api.syncUiState({ id: 'remote-access-pass', type: 'text', value: newPass });
      window.api.syncUiState({ id: 'remote-access-pin', type: 'text', value: '' });
    }

    if (remoteStatusMsg) {
      remoteStatusMsg.innerHTML = `<span style="color:#f59e0b; font-weight:500;">Reset. Press the eye button to see the new password.</span>`;
      setTimeout(() => {
        if (remoteStatusMsg) remoteStatusMsg.innerHTML = `<span style="color:var(--text-muted);">Credentials saved</span>`;
      }, 3000);
    }

    restartRemoteServer();
  });
}

// Initialize settings correctly on startup
document.addEventListener('DOMContentLoaded', () => {
  const isBrowserRemote = !window.api || !window.api.setMinimizeToTray;
  const activeLocationPort = window.location && window.location.port ? window.location.port : null;

  if (remotePortInput) {
    if (isBrowserRemote && activeLocationPort) {
      remotePortInput.value = activeLocationPort;
      localStorage.setItem('remote-access-port', activeLocationPort);
    } else {
      remotePortInput.value = localStorage.getItem('remote-access-port') || '3000';
    }
  }
  if (remoteUserInput) {
    remoteUserInput.value = localStorage.getItem('remote-access-user') || 'admin';
  }
  if (remotePassInput) {
    remotePassInput.value = localStorage.getItem('remote-access-pass') || '';
  }
  if (remotePinInput) {
    remotePinInput.value = localStorage.getItem('remote-access-pin') || '';
  }

  if (getSetting('remote-access')) {
    const port = parseInt(remotePortInput?.value) || 3000;
    const user = remoteUserInput?.value || 'admin';
    const pass = remotePassword();
    const pin = remotePinInput?.value || '';
    if (window.api && window.api.startRemoteServer) window.api.startRemoteServer({ port, user, pass, pin });
  }

  // ── Updates Controller ──────────────────────────────────────
  const checkUpdatesBtn = document.getElementById('check-updates-btn');
  const downloadUpdateBtn = document.getElementById('download-update-btn');
  const downloadUpdateBtnText = document.getElementById('download-update-btn-text');
  const viewReleaseBtn = document.getElementById('view-release-btn');
  const updateStatusText = document.getElementById('update-status-text');
  const updateDetailsText = document.getElementById('update-details-text');
  const settingsProgressWrap = document.getElementById('settings-update-progress-wrap');
  const settingsProgressBar = document.getElementById('settings-update-progress-bar');
  const appVersion = (window.api && window.api.appVersion) ? 'v' + window.api.appVersion : '';

  let latestReleaseUrl = 'https://github.com/jt-ito/nyx-dlp/releases';
  let activeUpdateInfo = null;

  if (updateStatusText && appVersion) {
    updateStatusText.textContent = `Current version: ${appVersion}`;
  }

  function handleUpdateResult(res) {
    if (!res) return;
    if (res.error) {
      if (updateStatusText) updateStatusText.innerHTML = `<span style="color: var(--accent-danger);">Check failed:</span> ${res.error}`;
      if (updateDetailsText) updateDetailsText.textContent = 'Please check your internet connection.';
      return;
    }

    activeUpdateInfo = res;

    if (res.hasUpdate) {
      latestReleaseUrl = res.releaseUrl || latestReleaseUrl;
      if (updateStatusText) {
        updateStatusText.innerHTML = `<span style="color: var(--success); font-weight: 600;">Update Available:</span> v${res.latestVersion}`;
      }
      if (updateDetailsText) {
        updateDetailsText.innerHTML = res.releaseName ? `<strong>${res.releaseName}</strong>` : `Latest version on GitHub is ready to install.`;
      }
      if (downloadUpdateBtn) {
        downloadUpdateBtn.style.display = 'inline-flex';
        if (downloadUpdateBtnText) {
          downloadUpdateBtnText.textContent = res.downloadedPath ? 'Restart & Install' : (res.downloadUrl ? 'Install Update' : 'View Release');
        }
      }
      if (viewReleaseBtn) {
        viewReleaseBtn.style.display = 'inline-flex';
      }

      // Show top-level update banner only if user has enabled the popup toggle
      if (getSetting('show-update-popup')) {
        showUpdateBanner(res);
      }
    } else {
      if (updateStatusText) {
        updateStatusText.innerHTML = `<span style="color: var(--success);">✔ nyx-dlp is up to date</span> (${appVersion || 'v' + res.currentVersion})`;
      }
      if (updateDetailsText) {
        updateDetailsText.textContent = 'You have the latest release installed.';
      }
      if (downloadUpdateBtn) {
        downloadUpdateBtn.style.display = 'none';
      }
      if (viewReleaseBtn) {
        viewReleaseBtn.style.display = 'none';
      }
      if (settingsProgressWrap) {
        settingsProgressWrap.style.display = 'none';
      }
    }
  }

  if (checkUpdatesBtn) {
    checkUpdatesBtn.addEventListener('click', async () => {
      checkUpdatesBtn.disabled = true;
      const originalHtml = checkUpdatesBtn.innerHTML;
      checkUpdatesBtn.innerHTML = `
        <svg class="spin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="animation: spin 1s linear infinite;"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>
        <span>Checking...</span>
      `;
      if (updateStatusText) updateStatusText.textContent = 'Connecting to GitHub...';
      if (updateDetailsText) updateDetailsText.textContent = '';

      try {
        if (window.api && window.api.checkForUpdates) {
          const result = await window.api.checkForUpdates();
          handleUpdateResult(result);
        }
      } catch (err) {
        handleUpdateResult({ error: err.message });
      } finally {
        checkUpdatesBtn.disabled = false;
        checkUpdatesBtn.innerHTML = originalHtml;
      }
    });
  }

  if (downloadUpdateBtn) {
    downloadUpdateBtn.addEventListener('click', async () => {
      if (activeUpdateInfo?.downloadedPath) {
        if (window.api && window.api.installAppUpdate) {
          window.api.installAppUpdate(activeUpdateInfo.downloadedPath);
        }
        return;
      }

      if (activeUpdateInfo?.downloadUrl && window.api && window.api.downloadAppUpdate) {
        downloadUpdateBtn.disabled = true;
        if (downloadUpdateBtnText) downloadUpdateBtnText.textContent = 'Downloading... (0%)';
        if (settingsProgressWrap) settingsProgressWrap.style.display = 'block';
        if (settingsProgressBar) settingsProgressBar.style.width = '0%';

        try {
          const dlRes = await window.api.downloadAppUpdate(activeUpdateInfo);
          activeUpdateInfo.downloadedPath = dlRes.filePath;
          downloadUpdateBtn.disabled = false;
          if (downloadUpdateBtnText) downloadUpdateBtnText.textContent = 'Restart & Install';
          if (updateDetailsText) updateDetailsText.textContent = 'Update downloaded! Click Restart & Install to apply.';
        } catch (err) {
          downloadUpdateBtn.disabled = false;
          if (downloadUpdateBtnText) downloadUpdateBtnText.textContent = 'Retry Install';
          if (updateDetailsText) updateDetailsText.textContent = 'Download failed: ' + err.message;
        }
        return;
      }

      if (window.api && window.api.openExternal) {
        window.api.openExternal(latestReleaseUrl);
      } else {
        window.open(latestReleaseUrl, '_blank');
      }
    });
  }

  if (viewReleaseBtn) {
    viewReleaseBtn.addEventListener('click', () => {
      if (window.api && window.api.openExternal) {
        window.api.openExternal(latestReleaseUrl);
      } else {
        window.open(latestReleaseUrl, '_blank');
      }
    });
  }

  // Handle background auto-update event on startup
  if (window.api && window.api.onUpdateAvailable) {
    window.api.onUpdateAvailable((info) => {
      handleUpdateResult(info);
    });
  }

  // Handle download progress & completion events from main process
  if (window.api && window.api.onAppUpdateProgress) {
    window.api.onAppUpdateProgress((prog) => {
      const p = prog.percent || 0;
      if (settingsProgressBar) settingsProgressBar.style.width = p + '%';
      if (downloadUpdateBtnText && downloadUpdateBtn?.disabled) {
        downloadUpdateBtnText.textContent = `Downloading... (${p}%)`;
      }
      const bannerBar = document.getElementById('update-banner-progress-bar');
      if (bannerBar) bannerBar.style.width = p + '%';
    });
  }

  if (window.api && window.api.onAppUpdateDownloaded) {
    window.api.onAppUpdateDownloaded((data) => {
      if (activeUpdateInfo) {
        activeUpdateInfo.downloadedPath = data.filePath;
      }
      if (downloadUpdateBtn) {
        downloadUpdateBtn.disabled = false;
        if (downloadUpdateBtnText) downloadUpdateBtnText.textContent = 'Restart & Install';
      }
      if (updateDetailsText) {
        updateDetailsText.textContent = 'Update downloaded and ready to install.';
      }
      // Update banner state if visible
      const bannerInstallBtn = document.getElementById('update-banner-install-btn');
      const bannerDesc = document.getElementById('update-banner-desc');
      if (bannerInstallBtn) {
        bannerInstallBtn.style.display = 'inline-flex';
        bannerInstallBtn.disabled = false;
        bannerInstallBtn.textContent = 'Restart & Install';
        bannerInstallBtn.onclick = () => {
          if (window.api && window.api.installAppUpdate) {
            window.api.installAppUpdate(data.filePath);
          }
        };
      }
      if (bannerDesc) {
        bannerDesc.textContent = 'Update is downloaded and ready to install.';
        bannerDesc.style.display = 'block';
      }
    });
  }

  // ── Discord Bot Controller ──────────────────────────────────
  let hasSavedToken = false;
  const discordTokenInput = document.getElementById('discord-bot-token');
  const discordClientIdInput = document.getElementById('discord-bot-client-id');
  const discordDownloadDir = document.getElementById('discord-download-dir');
  const discordBrowseDirBtn = document.getElementById('discord-browse-dir');
  const discordInviteUrlInput = document.getElementById('discord-invite-url');
  const discordCopyInviteBtn = document.getElementById('discord-copy-invite');
  const discordOpenInviteBtn = document.getElementById('discord-open-invite');
  const discordConnectBtn = document.getElementById('discord-connect-btn');
  const discordSyncCmdsBtn = document.getElementById('discord-sync-commands-btn');
  const discordStatusBadge = document.getElementById('discord-status-badge');
  const discordLogStatus = document.getElementById('discord-log-status');
  const discordToggleTokenVis = document.getElementById('discord-toggle-token-vis');
  const discordDevPortalLink = document.getElementById('discord-dev-portal-link');

  function calculateInviteUrl(clientId) {
    if (!clientId) return '';
    return `https://discord.com/oauth2/authorize?client_id=${clientId}&scope=bot%20applications.commands&permissions=274878024704`;
  }

  function extractClientIdFromToken(token) {
    if (!token || typeof token !== 'string') return '';
    const trimmed = token.trim();
    const parts = trimmed.split('.');
    if (parts.length >= 2) {
      try {
        const decoded = atob(parts[0]);
        if (/^\d{17,21}$/.test(decoded)) {
          return decoded;
        }
      } catch (_) { }
    }
    return '';
  }

  function handleTokenOrClientChange() {
    const token = discordTokenInput?.value?.trim() || '';
    const extractedId = extractClientIdFromToken(token);

    if (extractedId && discordClientIdInput && !discordClientIdInput.value) {
      discordClientIdInput.value = extractedId;
    }

    const clientId = discordClientIdInput?.value?.trim() || extractedId;
    if (discordInviteUrlInput) {
      discordInviteUrlInput.value = calculateInviteUrl(clientId);
    }
  }

  if (discordTokenInput) {
    discordTokenInput.addEventListener('input', handleTokenOrClientChange);
    discordTokenInput.addEventListener('change', handleTokenOrClientChange);
    discordTokenInput.addEventListener('paste', () => setTimeout(handleTokenOrClientChange, 50));
  }

  if (discordClientIdInput) {
    discordClientIdInput.addEventListener('input', () => {
      const clientId = discordClientIdInput.value.trim();
      if (discordInviteUrlInput) {
        discordInviteUrlInput.value = calculateInviteUrl(clientId);
      }
    });
  }

  function updateDiscordStatusUI(data) {
    if (!data) return;
    const status = data.status || 'disconnected';
    const botUser = data.botUser;
    const token = discordTokenInput?.value?.trim() || '';
    const extractedId = extractClientIdFromToken(token);
    const clientId = data.clientId || data.savedClientId || extractedId || '';
    const inviteUrl = data.inviteUrl || calculateInviteUrl(clientId);

    if (discordInviteUrlInput && inviteUrl) {
      discordInviteUrlInput.value = inviteUrl;
    }
    if (discordClientIdInput && clientId && !discordClientIdInput.value) {
      discordClientIdInput.value = clientId;
    }

    if (discordStatusBadge) {
      if (status === 'connected') {
        const name = botUser?.username ? `@${botUser.username}` : 'Online';
        discordStatusBadge.style.background = 'rgba(16, 185, 129, 0.15)';
        discordStatusBadge.style.color = '#10b981';
        discordStatusBadge.textContent = `● Connected (${name})`;
      } else if (status === 'connecting') {
        discordStatusBadge.style.background = 'rgba(59, 130, 246, 0.15)';
        discordStatusBadge.style.color = '#3b82f6';
        discordStatusBadge.textContent = '● Connecting...';
      } else if (status === 'error') {
        discordStatusBadge.style.background = 'rgba(239, 68, 68, 0.15)';
        discordStatusBadge.style.color = '#ef4444';
        discordStatusBadge.textContent = '● Error';
      } else {
        discordStatusBadge.style.background = 'rgba(255, 255, 255, 0.06)';
        discordStatusBadge.style.color = 'var(--text-muted)';
        discordStatusBadge.textContent = 'Disconnected';
      }
    }

    if (discordConnectBtn) {
      if (status === 'connected') {
        discordConnectBtn.textContent = 'Disconnect';
        discordConnectBtn.className = 'btn btn-ghost';
      } else if (status === 'connecting') {
        discordConnectBtn.textContent = 'Connecting...';
        discordConnectBtn.className = 'btn btn-primary';
      } else {
        discordConnectBtn.textContent = 'Connect Bot';
        discordConnectBtn.className = 'btn btn-primary';
      }
    }

    if (discordLogStatus) {
      if (status === 'connected') {
        discordLogStatus.innerHTML = `<span style="color:#10b981;">✔ Online and listening for slash commands</span>`;
      } else if (status === 'error') {
        discordLogStatus.innerHTML = `<span style="color:#ef4444;">${data.error || 'Connection failed'}</span>`;
      } else if (status === 'connecting') {
        discordLogStatus.textContent = 'Connecting to Discord Gateway...';
      } else {
        discordLogStatus.textContent = 'Ready to connect';
      }
    }
  }

  // Load saved state on startup
  if (window.api && window.api.getDiscordBotStatus) {
    window.api.getDiscordBotStatus().then(statusObj => {
      if (discordTokenInput && statusObj.savedToken) discordTokenInput.value = statusObj.savedToken;
      if (discordTokenInput && statusObj.hasSavedToken) {
        hasSavedToken = true;
        discordTokenInput.placeholder = 'Saved on the host. Paste a new one to replace it.';
      }
      if (discordClientIdInput && statusObj.savedClientId) discordClientIdInput.value = statusObj.savedClientId;
      let savedDir = statusObj.savedDownloadDir || statusObj.downloadDir;
      if (savedDir === 'undefined' || savedDir === 'null') savedDir = '';
      if (discordDownloadDir) {
        if (savedDir) {
          discordDownloadDir.value = savedDir;
        } else if (discordDownloadDir.value === 'undefined' || discordDownloadDir.value === 'null') {
          discordDownloadDir.value = '';
        }
      }
      handleTokenOrClientChange();
      updateDiscordStatusUI(statusObj);
    }).catch(() => { });
  }

  // Real-time Gateway status updates
  if (window.api && window.api.onDiscordBotStatus) {
    window.api.onDiscordBotStatus(updateDiscordStatusUI);
  }

  // bgutil PO-token server: two separate, mutually exclusive audiences —
  // "dep-use-bgutil" (bundled, auto-managed by main.js) vs "dep-use-bgutil-external"
  // (their own already-running server). Only one can be active at a time.
  const bgutilStatusEl = document.getElementById('dep-bgutil-status');
  const bgutilToggle = document.querySelector('[data-setting="dep-use-bgutil"]');
  const bgutilExternalToggle = document.querySelector('[data-setting="dep-use-bgutil-external"]');
  let lastBgutilStatus = null;
  function updateBgutilStatusUI(status) {
    if (status) lastBgutilStatus = status;
    status = status || lastBgutilStatus;
    if (!bgutilStatusEl || !status) return;
    const usingExternal = !!bgutilExternalToggle?.checked;
    const labels = {
      stopped: usingExternal ? '● Using your own server' : '● Not running',
      installing: '● Installing (one-time, ~100MB)...',
      starting: '● Starting...',
      running: `● Running on 127.0.0.1:${status.port}`,
      error: `● ${status.detail || 'Failed to start'}`
    };
    bgutilStatusEl.textContent = labels[status.state] || `● ${status.state}`;
    bgutilStatusEl.style.color = (status.state === 'running' || (status.state === 'stopped' && usingExternal)) ? 'var(--success)'
      : status.state === 'error' ? 'var(--danger)'
      : 'var(--text-subtle)';
  }
  if (window.api && window.api.getBgutilStatus) {
    window.api.getBgutilStatus().then(updateBgutilStatusUI).catch(() => {});
  }
  if (window.api && window.api.onBgutilStatus) {
    window.api.onBgutilStatus(updateBgutilStatusUI);
  }
  if (bgutilToggle && bgutilExternalToggle) {
    bgutilToggle.addEventListener('change', () => {
      if (bgutilToggle.checked && bgutilExternalToggle.checked) {
        bgutilExternalToggle.checked = false;
        bgutilExternalToggle.dispatchEvent(new Event('change', { bubbles: true }));
      }
      updateBgutilStatusUI();
    });
    bgutilExternalToggle.addEventListener('change', () => {
      if (bgutilExternalToggle.checked && bgutilToggle.checked) {
        bgutilToggle.checked = false;
        bgutilToggle.dispatchEvent(new Event('change', { bubbles: true }));
      }
      updateBgutilStatusUI();
    });
  }

  if (discordToggleTokenVis && discordTokenInput) {
    discordToggleTokenVis.addEventListener('click', () => {
      discordTokenInput.type = discordTokenInput.type === 'password' ? 'text' : 'password';
    });
  }

  if (discordDevPortalLink) {
    discordDevPortalLink.addEventListener('click', (e) => {
      e.preventDefault();
      const url = 'https://discord.com/developers/applications';
      if (window.api && window.api.openExternal) window.api.openExternal(url);
      else window.open(url, '_blank');
    });
  }

  if (discordBrowseDirBtn && discordDownloadDir) {
    discordBrowseDirBtn.addEventListener('click', async () => {
      let folder = null;
      if (window.api && window.api.pickFolder) {
        folder = await window.api.pickFolder();
      } else if (typeof window.pickRemoteDirectory === 'function') {
        folder = await window.pickRemoteDirectory(discordDownloadDir.value || '');
      }
      if (folder) {
        discordDownloadDir.value = folder;
        discordDownloadDir.dispatchEvent(new Event('input', { bubbles: true }));
        discordDownloadDir.dispatchEvent(new Event('change', { bubbles: true }));
        localStorage.setItem('field:discord-download-dir', folder);
        if (window.api && window.api.syncUiState) {
          window.api.syncUiState({ id: 'discord-download-dir', type: 'text', value: folder });
        }
      }
    });
  }

  if (discordDownloadDir) {
    discordDownloadDir.addEventListener('input', () => {
      localStorage.setItem('field:discord-download-dir', discordDownloadDir.value);
      if (window.api && window.api.syncUiState) {
        window.api.syncUiState({ id: 'discord-download-dir', type: 'text', value: discordDownloadDir.value });
      }
    });
    discordDownloadDir.addEventListener('change', () => {
      localStorage.setItem('field:discord-download-dir', discordDownloadDir.value);
      if (window.api && window.api.syncUiState) {
        window.api.syncUiState({ id: 'discord-download-dir', type: 'text', value: discordDownloadDir.value });
      }
    });
  }

  async function safeCopyToClipboard(text) {
    if (!text) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) { }
    }
    try {
      const textArea = document.createElement('textarea');
      textArea.value = text;
      textArea.style.position = 'fixed';
      textArea.style.left = '-9999px';
      textArea.style.top = '-9999px';
      textArea.setAttribute('readonly', '');
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();
      const successful = document.execCommand('copy');
      document.body.removeChild(textArea);
      if (successful) return true;
    } catch (_) { }
    return false;
  }
  window.safeCopyToClipboard = safeCopyToClipboard;

  if (discordCopyInviteBtn && discordInviteUrlInput) {
    discordCopyInviteBtn.addEventListener('click', async () => {
      if (discordInviteUrlInput.value) {
        await safeCopyToClipboard(discordInviteUrlInput.value);
        const orig = discordCopyInviteBtn.textContent;
        discordCopyInviteBtn.textContent = 'Copied!';
        setTimeout(() => discordCopyInviteBtn.textContent = orig, 2000);
      }
    });
  }

  if (discordOpenInviteBtn && discordInviteUrlInput) {
    discordOpenInviteBtn.addEventListener('click', () => {
      if (discordInviteUrlInput.value) {
        if (window.api && window.api.openExternal) window.api.openExternal(discordInviteUrlInput.value);
        else window.open(discordInviteUrlInput.value, '_blank');
      }
    });
  }

  if (discordConnectBtn) {
    discordConnectBtn.addEventListener('click', async () => {
      if (discordConnectBtn.textContent === 'Disconnect') {
        if (window.api && window.api.stopDiscordBot) {
          const res = await window.api.stopDiscordBot();
          updateDiscordStatusUI(res);
        }
      } else {
        const token = discordTokenInput?.value || '';
        const clientId = discordClientIdInput?.value || '';
        const downloadDir = discordDownloadDir?.value || '';
        if (!token && !hasSavedToken) {
          if (discordLogStatus) discordLogStatus.innerHTML = `<span style="color:#ef4444;">Please paste a Bot Token</span>`;
          return;
        }
        if (window.api && window.api.startDiscordBot) {
          discordConnectBtn.disabled = true;
          try {
            const res = await window.api.startDiscordBot({ token, clientId, downloadDir });
            updateDiscordStatusUI(res);
          } finally {
            discordConnectBtn.disabled = false;
          }
        }
      }
    });
  }

  if (discordSyncCmdsBtn) {
    discordSyncCmdsBtn.addEventListener('click', async () => {
      discordSyncCmdsBtn.disabled = true;
      const orig = discordSyncCmdsBtn.textContent;
      discordSyncCmdsBtn.textContent = 'Syncing...';
      try {
        if (window.api && window.api.syncDiscordCommands) {
          const res = await window.api.syncDiscordCommands();
          if (res && res.success) {
            if (discordLogStatus) discordLogStatus.innerHTML = `<span style="color:#10b981;">✔ All slash commands re-synced with Discord!</span>`;
          } else {
            if (discordLogStatus) discordLogStatus.innerHTML = `<span style="color:#ef4444;">Sync failed: ${res?.error || 'Unknown error'}</span>`;
          }
        }
      } finally {
        discordSyncCmdsBtn.disabled = false;
        discordSyncCmdsBtn.textContent = orig;
      }
    });
  }

  // ── Linux systemd Service Modal ──────────────────────────────
  const linuxSvcModal = document.getElementById('linux-service-modal');
  const closeLinuxSvcBtn = document.getElementById('close-linux-service-modal');
  const doneLinuxSvcBtn = document.getElementById('done-linux-service-modal');
  const viewLinuxSvcLink = document.getElementById('view-linux-svc-guide');
  const svcUserInput = document.getElementById('svc-user');
  const svcPortInput = document.getElementById('svc-port');
  const svcModeSelect = document.getElementById('svc-mode');
  const svcFilePreview = document.getElementById('svc-file-preview');
  const svcCmdPreview = document.getElementById('svc-cmd-preview');
  const copySvcFileBtn = document.getElementById('copy-svc-file-btn');
  const copySvcCmdBtn = document.getElementById('copy-svc-cmd-btn');

  function renderLinuxServiceTemplate() {
    const user = svcUserInput?.value?.trim() || 'jt';
    const port = svcPortInput?.value?.trim() || '3050';
    const mode = svcModeSelect?.value || 'server';
    const authUser = document.getElementById('remote-access-user')?.value?.trim() || 'admin';
    const authPass = document.getElementById('remote-access-pass')?.value?.trim() || '';
    const authPin = document.getElementById('remote-access-pin')?.value?.trim() || '';

    let credArgs = `--user ${authUser}`;
    if (authPass && authPass !== 'secret') credArgs += ` --pass ${authPass}`;
    if (authPin) {
      credArgs += ` --pin ${authPin}`;
    }

    let execCmd = `/usr/local/bin/nyx-dlp-cli server --port ${port} ${credArgs}`;
    let desc = 'nyx-dlp Remote Web Access Server';

    if (mode === 'discord') {
      execCmd = '/usr/local/bin/nyx-dlp-cli discord';
      desc = 'nyx-dlp Discord Bot Background Service';
    } else if (mode === 'gui') {
      execCmd = '/opt/nyx-dlp/nyx-dlp --minimized';
      desc = 'nyx-dlp Desktop Application';
    }

    const homeDir = user === 'root' ? '/root' : `/home/${user}`;

    const serviceContent = `[Unit]
Description=${desc}
After=network.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${homeDir}
ExecStart=${execCmd}
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target`;

    if (svcFilePreview) svcFilePreview.value = serviceContent;

    const quickCmd = `sudo tee /etc/systemd/system/nyx-dlp.service > /dev/null << 'EOF'
${serviceContent}
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now nyx-dlp`;

    if (svcCmdPreview) svcCmdPreview.value = quickCmd;
  }

  window.openLinuxServiceModal = function () {
    if (!linuxSvcModal) return;
    if (svcUserInput && !svcUserInput.value) {
      svcUserInput.value = 'jt';
    }
    if (svcPortInput && !svcPortInput.value) {
      const portVal = document.getElementById('remote-access-port')?.value || '3050';
      svcPortInput.value = portVal;
    }
    renderLinuxServiceTemplate();
    linuxSvcModal.style.display = 'flex';
  };

  if (viewLinuxSvcLink) {
    viewLinuxSvcLink.addEventListener('click', (e) => {
      e.preventDefault();
      window.openLinuxServiceModal();
    });
  }

  if (closeLinuxSvcBtn) closeLinuxSvcBtn.addEventListener('click', () => { linuxSvcModal.style.display = 'none'; });
  if (doneLinuxSvcBtn) doneLinuxSvcBtn.addEventListener('click', () => { linuxSvcModal.style.display = 'none'; });
  if (linuxSvcModal) {
    linuxSvcModal.addEventListener('click', (e) => {
      if (e.target === linuxSvcModal) linuxSvcModal.style.display = 'none';
    });
  }

  [svcUserInput, svcPortInput, svcModeSelect].forEach(el => {
    if (el) {
      el.addEventListener('input', renderLinuxServiceTemplate);
      el.addEventListener('change', renderLinuxServiceTemplate);
    }
  });

  if (copySvcFileBtn && svcFilePreview) {
    copySvcFileBtn.addEventListener('click', async () => {
      await safeCopyToClipboard(svcFilePreview.value);
      const orig = copySvcFileBtn.textContent;
      copySvcFileBtn.textContent = 'Copied!';
      setTimeout(() => copySvcFileBtn.textContent = orig, 1800);
    });
  }

  if (copySvcCmdBtn && svcCmdPreview) {
    copySvcCmdBtn.addEventListener('click', async () => {
      await safeCopyToClipboard(svcCmdPreview.value);
      const orig = copySvcCmdBtn.textContent;
      copySvcCmdBtn.textContent = 'Copied Commands!';
      setTimeout(() => copySvcCmdBtn.textContent = orig, 1800);
    });
  }

  // ── History Exclude Sites Tag Manager ──────────────────────
  const siteInput = document.getElementById('history-exclude-site-input');
  const addSiteBtn = document.getElementById('history-exclude-add-btn');
  const hiddenSitesInput = document.getElementById('history-exclude-sites');
  const tagsContainer = document.getElementById('history-exclude-tags');

  function getExcludedSitesList() {
    const raw = localStorage.getItem('field:history-exclude-sites') || hiddenSitesInput?.value || '';
    return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  }

  function saveExcludedSitesList(list) {
    const unique = Array.from(new Set(list));
    const val = unique.join(', ');
    if (hiddenSitesInput) {
      hiddenSitesInput.value = val;
      hiddenSitesInput.dispatchEvent(new Event('input', { bubbles: true }));
      hiddenSitesInput.dispatchEvent(new Event('change', { bubbles: true }));
    }
    localStorage.setItem('field:history-exclude-sites', val);
    if (window.api && window.api.syncUiState) {
      window.api.syncUiState({ id: 'history-exclude-sites', type: 'text', value: val });
    }
    renderExcludedSitesTags();
  }

  function cleanDomain(input) {
    let s = input.trim().toLowerCase();
    s = s.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').trim();
    return s;
  }

  function addSitesFromInput() {
    if (!siteInput) return;
    const val = siteInput.value.trim();
    if (!val) return;

    const parts = val.split(/[\s,\n]+/).map(cleanDomain).filter(Boolean);
    if (parts.length === 0) return;

    const current = getExcludedSitesList();
    parts.forEach(p => {
      if (!current.includes(p)) current.push(p);
    });

    saveExcludedSitesList(current);
    siteInput.value = '';
    siteInput.classList.add('flash-highlight');
    setTimeout(() => siteInput.classList.remove('flash-highlight'), 600);
  }

  function renderExcludedSitesTags() {
    if (!tagsContainer) return;
    tagsContainer.innerHTML = '';
    const sites = getExcludedSitesList();
    if (sites.length === 0) {
      tagsContainer.innerHTML = '<span style="font-size: 11.5px; color: var(--text-muted); font-style: italic;">No sites excluded yet.</span>';
      return;
    }

    sites.forEach((site) => {
      const tag = document.createElement('div');
      tag.className = 'site-tag';
      tag.innerHTML = `
        <span>${site}</span>
        <button type="button" class="site-tag-remove" title="Remove ${site}">✕</button>
      `;
      tag.querySelector('.site-tag-remove').addEventListener('click', (e) => {
        e.stopPropagation();
        const updated = getExcludedSitesList().filter(s => s !== site);
        saveExcludedSitesList(updated);
      });
      tagsContainer.appendChild(tag);
    });
  }

  if (siteInput) {
    siteInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addSitesFromInput();
      }
    });
  }

  if (addSiteBtn) {
    addSiteBtn.addEventListener('click', () => {
      addSitesFromInput();
    });
  }

  renderExcludedSitesTags();

  // ── Per-Site Download Presets Manager ────────────────────────
  const sitePresetsList = document.getElementById('site-presets-list');
  const addSitePresetBtn = document.getElementById('add-site-preset-btn');
  const resetSitePresetsBtn = document.getElementById('reset-site-presets-btn');
  const sitePresetModal = document.getElementById('site-preset-modal');
  const closeSitePresetModalBtn = document.getElementById('close-site-preset-modal');
  const cancelSitePresetModalBtn = document.getElementById('cancel-site-preset-modal');
  const saveSitePresetModalBtn = document.getElementById('save-site-preset-modal');

  const defaultPresets = window.NyxSitePresets ? window.NyxSitePresets.DEFAULT_SITE_PRESETS : [];

  function getSitePresets() {
    try {
      const raw = localStorage.getItem('field:site-presets');
      if (raw && raw !== 'undefined' && raw !== 'null') {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (_) {}
    return JSON.parse(JSON.stringify(defaultPresets));
  }
  window.getSitePresets = getSitePresets;

  function saveSitePresets(presets) {
    const jsonStr = JSON.stringify(presets);
    localStorage.setItem('field:site-presets', jsonStr);
    if (window.api && window.api.syncUiState) {
      window.api.syncUiState({ id: 'site-presets', type: 'text', value: jsonStr });
    }
    renderSitePresets();
  }
  window.saveSitePresets = saveSitePresets;

  function renderSitePresets() {
    if (!sitePresetsList) return;
    sitePresetsList.innerHTML = '';
    const presets = getSitePresets();

    presets.forEach((preset) => {
      const card = document.createElement('div');
      card.className = `site-preset-card ${preset.enabled ? '' : 'disabled'}`;
      card.dataset.id = preset.id;

      const domainsText = (preset.domains || []).join(', ') || 'No domains';
      const isCustom = !defaultPresets.some(d => d.id === preset.id);

      card.innerHTML = `
        <div class="site-preset-card-header">
          <div class="site-preset-name">
            <span>${preset.name || 'Custom Site'}</span>
            ${isCustom ? '<span style="font-size: 10px; padding: 2px 7px; border-radius: 6px; background: rgba(99, 102, 241, 0.2); color: #818cf8; font-weight: 600;">Custom</span>' : ''}
          </div>
          <label class="toggle-switch" title="${preset.enabled ? 'Enabled' : 'Disabled'}">
            <input type="checkbox" class="preset-toggle-enable" ${preset.enabled ? 'checked' : ''} />
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
          </label>
        </div>
        <div class="site-preset-domains" title="${domainsText}">${domainsText}</div>
        <div class="site-preset-chips">
          <span class="site-chip accent">⚡ ${preset.concurrent || 1} conn</span>
          <span class="site-chip ${preset.useCookies ? 'active' : ''}">🍪 Cookies ${preset.useCookies ? 'ON' : 'OFF'}</span>
          <span class="site-chip">${preset.container ? preset.container.toUpperCase() : 'MP4'}</span>
          ${preset.embedSubs || preset.dlSubs ? '<span class="site-chip active">📝 Subs</span>' : ''}
          ${preset.embedThumb || preset.dlThumb ? '<span class="site-chip active">🖼️ Thumb</span>' : ''}
          ${preset.autoRepair ? '<span class="site-chip active">🛠️ Auto-Repair</span>' : ''}
          ${preset.client && preset.client !== 'default' ? `<span class="site-chip">👤 ${preset.client}</span>` : ''}
        </div>
        <div class="site-preset-card-actions">
          <button type="button" class="btn btn-ghost edit-preset-btn" style="font-size: 11px; padding: 4px 10px; border-radius: var(--radius-sm, 6px);">Edit</button>
          ${isCustom ? '<button type="button" class="btn btn-ghost delete-preset-btn" style="font-size: 11px; padding: 4px 10px; color: var(--danger); border-radius: var(--radius-sm, 6px);">Delete</button>' : ''}
        </div>
      `;

      // Enable/disable toggle
      card.querySelector('.preset-toggle-enable').addEventListener('change', (e) => {
        const list = getSitePresets();
        const item = list.find(p => p.id === preset.id);
        if (item) {
          item.enabled = e.target.checked;
          saveSitePresets(list);
        }
      });

      // Edit action
      card.querySelector('.edit-preset-btn').addEventListener('click', () => {
        openSitePresetModal(preset);
      });

      // Delete action
      const deleteBtn = card.querySelector('.delete-preset-btn');
      if (deleteBtn) {
        deleteBtn.addEventListener('click', () => {
          const list = getSitePresets().filter(p => p.id !== preset.id);
          saveSitePresets(list);
        });
      }

      sitePresetsList.appendChild(card);
    });
  }

  function openSitePresetModal(preset = null) {
    if (!sitePresetModal) return;
    const isNew = !preset;
    const p = preset || {
      id: 'custom-' + Date.now(),
      name: '',
      domains: [],
      enabled: true,
      concurrent: 5,
      useCookies: false,
      client: 'default',
      format: 'bestvideo+bestaudio/best',
      container: 'mp4',
      dlSubs: false,
      embedSubs: false,
      dlThumb: true,
      embedThumb: true,
      dlDesc: false,
      dlComments: false,
      dlChat: false,
      autoRepair: false,
      extraArgs: ''
    };

    const titleEl = document.getElementById('site-preset-modal-title');
    if (titleEl) titleEl.textContent = isNew ? '⚡ Add Site Preset' : `⚡ Edit Preset: ${p.name}`;

    document.getElementById('sp-edit-id').value = p.id;
    document.getElementById('sp-edit-name').value = p.name || '';
    document.getElementById('sp-edit-concurrent').value = p.concurrent || 5;
    document.getElementById('sp-edit-domains').value = (p.domains || []).join(', ');
    document.getElementById('sp-edit-format').value = p.format || 'bestvideo+bestaudio/best';
    document.getElementById('sp-edit-container').value = p.container || 'mp4';
    document.getElementById('sp-edit-client').value = p.client || 'default';
    document.getElementById('sp-edit-extra').value = p.extraArgs || '';
    document.getElementById('sp-edit-use-cookies').checked = !!p.useCookies;
    document.getElementById('sp-edit-subs').checked = !!p.dlSubs;
    document.getElementById('sp-edit-embed-subs').checked = !!p.embedSubs;
    document.getElementById('sp-edit-thumb').checked = !!p.dlThumb;
    document.getElementById('sp-edit-embed-thumb').checked = !!p.embedThumb;
    document.getElementById('sp-edit-autorepair').checked = !!p.autoRepair;

    sitePresetModal.style.display = 'flex';
  }

  function closeSitePresetModal() {
    if (sitePresetModal) sitePresetModal.style.display = 'none';
  }

  if (addSitePresetBtn) addSitePresetBtn.addEventListener('click', () => openSitePresetModal());
  if (resetSitePresetsBtn) {
    resetSitePresetsBtn.addEventListener('click', () => {
      saveSitePresets(JSON.parse(JSON.stringify(defaultPresets)));
    });
  }
  if (closeSitePresetModalBtn) closeSitePresetModalBtn.addEventListener('click', closeSitePresetModal);
  if (cancelSitePresetModalBtn) cancelSitePresetModalBtn.addEventListener('click', closeSitePresetModal);

  if (saveSitePresetModalBtn) {
    saveSitePresetModalBtn.addEventListener('click', () => {
      const id = document.getElementById('sp-edit-id').value || ('custom-' + Date.now());
      const name = document.getElementById('sp-edit-name').value.trim() || 'Custom Site';
      const domainsRaw = document.getElementById('sp-edit-domains').value;
      const domains = domainsRaw.split(/[\s,]+/).map(d => d.trim().toLowerCase()).filter(Boolean);
      const concurrent = parseInt(document.getElementById('sp-edit-concurrent').value) || 5;
      const format = document.getElementById('sp-edit-format').value;
      const container = document.getElementById('sp-edit-container').value;
      const client = document.getElementById('sp-edit-client').value;
      const extraArgs = document.getElementById('sp-edit-extra').value.trim();
      const useCookies = document.getElementById('sp-edit-use-cookies').checked;
      const dlSubs = document.getElementById('sp-edit-subs').checked;
      const embedSubs = document.getElementById('sp-edit-embed-subs').checked;
      const dlThumb = document.getElementById('sp-edit-thumb').checked;
      const embedThumb = document.getElementById('sp-edit-embed-thumb').checked;
      const autoRepair = document.getElementById('sp-edit-autorepair').checked;

      const list = getSitePresets();
      const idx = list.findIndex(p => p.id === id);
      const updatedItem = {
        id,
        name,
        domains,
        enabled: idx >= 0 ? list[idx].enabled : true,
        concurrent,
        format,
        container,
        client,
        extraArgs,
        useCookies,
        dlSubs,
        embedSubs,
        dlThumb,
        embedThumb,
        autoRepair
      };

      if (idx >= 0) {
        list[idx] = updatedItem;
      } else {
        list.push(updatedItem);
      }

      saveSitePresets(list);
      closeSitePresetModal();
    });
  }

  renderSitePresets();

  // ── Discord Bot Default Download Preferences ────────────────
  const discordDefControls = [
    { id: 'discord-def-format', type: 'select', default: 'bestvideo+bestaudio/best' },
    { id: 'discord-def-container', type: 'select', default: 'mp4' },
    { id: 'discord-def-concurrent', type: 'number', default: 5 },
    { id: 'discord-def-subs', type: 'checkbox', default: true },
    { id: 'discord-def-thumb', type: 'checkbox', default: true },
    { id: 'discord-def-desc', type: 'checkbox', default: false },
    { id: 'discord-def-autorepair', type: 'checkbox', default: true },
    { id: 'discord-def-cookies', type: 'checkbox', default: false }
  ];

  function getDiscordDownloadDefaults() {
    const defaults = {};
    discordDefControls.forEach(ctrl => {
      const el = document.getElementById(ctrl.id);
      if (ctrl.type === 'checkbox') {
        const saved = localStorage.getItem(`field:${ctrl.id}`);
        defaults[ctrl.id] = saved !== null ? saved === 'true' : ctrl.default;
        if (el) el.checked = defaults[ctrl.id];
      } else {
        const saved = localStorage.getItem(`field:${ctrl.id}`);
        defaults[ctrl.id] = (saved && saved !== 'undefined' && saved !== 'null') ? saved : ctrl.default;
        if (el) el.value = defaults[ctrl.id];
      }
    });
    return defaults;
  }
  window.getDiscordDownloadDefaults = getDiscordDownloadDefaults;

  discordDefControls.forEach(ctrl => {
    const el = document.getElementById(ctrl.id);
    if (!el) return;
    const evt = ctrl.type === 'checkbox' ? 'change' : 'input';
    el.addEventListener(evt, () => {
      const val = ctrl.type === 'checkbox' ? el.checked : el.value;
      localStorage.setItem(`field:${ctrl.id}`, val);
      if (window.api && window.api.syncUiState) {
        window.api.syncUiState({ id: ctrl.id, type: ctrl.type, value: val, checked: el.checked });
      }
    });
  });

  getDiscordDownloadDefaults();

  // ── Two-Pane Settings Category & Search Navigation ───────────
  function initSettingsCategoryNav() {
    const navItems = document.querySelectorAll('.settings-nav-item');
    const contentPane = document.getElementById('settings-content-pane');
    const sectionsContainer = document.getElementById('settings-sections-container');
    const sections = sectionsContainer ? sectionsContainer.querySelectorAll('.settings-section') : [];
    const searchInput = document.getElementById('settings-search-input');
    const searchClear = document.getElementById('settings-search-clear');
    const searchBanner = document.getElementById('settings-search-results-banner');
    const searchCount = document.getElementById('settings-search-results-count');
    const searchResetBtn = document.getElementById('settings-search-reset-btn');

    if (!navItems.length || !sections.length) return;

    let activeCat = 'general';

    function switchCategory(cat) {
      activeCat = cat || 'general';

      // Clear search if one was active
      if (searchInput && searchInput.value) {
        searchInput.value = '';
      }
      if (searchClear) searchClear.style.display = 'none';
      if (searchBanner) searchBanner.style.display = 'none';

      navItems.forEach(btn => {
        const match = btn.dataset.settingsCat === cat;
        btn.classList.toggle('active', match);
      });

      sections.forEach(sec => {
        const belongs = cat === 'all' || sec.dataset.cat === cat;
        sec.style.display = belongs ? '' : 'none';
      });

      const resetScroll = () => {
        const mainContent = document.querySelector('.content');
        if (mainContent) mainContent.scrollTop = 0;
        if (contentPane) contentPane.scrollTop = 0;
        const tabSettings = document.getElementById('tab-settings');
        if (tabSettings) tabSettings.scrollTop = 0;
        window.scrollTo(0, 0);
      };
      resetScroll();
      requestAnimationFrame(resetScroll);
    }

    window.switchSettingsCategory = switchCategory;

    navItems.forEach(btn => {
      btn.addEventListener('click', () => {
        const cat = btn.dataset.settingsCat;
        if (cat) switchCategory(cat);
      });
    });

    function performSearch(query) {
      const q = (query || '').trim().toLowerCase();
      if (!q) {
        if (searchClear) searchClear.style.display = 'none';
        if (searchBanner) searchBanner.style.display = 'none';
        switchCategory(activeCat);
        return;
      }

      if (searchClear) searchClear.style.display = 'flex';
      navItems.forEach(btn => btn.classList.remove('active'));

      let matchingSections = 0;
      let totalSettingMatches = 0;

      sections.forEach(sec => {
        const title = (sec.querySelector('.settings-section-title')?.textContent || '').toLowerCase();
        const desc = (sec.querySelector('.settings-section-desc')?.textContent || '').toLowerCase();

        let sectionMatched = title.includes(q) || desc.includes(q);
        let itemsInSecMatched = 0;

        const cards = sec.querySelectorAll('.toggle-card, .settings-hub-card, .site-presets-grid, #history-options-group');
        cards.forEach(card => {
          const cardText = (card.textContent || '').toLowerCase();
          if (cardText.includes(q)) {
            itemsInSecMatched++;
          }
        });

        if (sectionMatched || itemsInSecMatched > 0) {
          sec.style.display = '';
          matchingSections++;
          totalSettingMatches += (itemsInSecMatched > 0 ? itemsInSecMatched : 1);
        } else {
          sec.style.display = 'none';
        }
      });

      if (searchBanner && searchCount) {
        searchBanner.style.display = 'flex';
        if (matchingSections === 0) {
          searchCount.textContent = `No settings matched "${query.trim()}"`;
        } else {
          searchCount.textContent = `Found ${matchingSections} section${matchingSections === 1 ? '' : 's'} (${totalSettingMatches} setting${totalSettingMatches === 1 ? '' : 's'}) matching "${query.trim()}"`;
        }
      }
    }

    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        performSearch(e.target.value);
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          searchInput.value = '';
          performSearch('');
        }
      });
    }

    if (searchClear) {
      searchClear.addEventListener('click', () => {
        if (searchInput) {
          searchInput.value = '';
          searchInput.focus();
        }
        performSearch('');
      });
    }

    if (searchResetBtn) {
      searchResetBtn.addEventListener('click', () => {
        if (searchInput) searchInput.value = '';
        performSearch('');
      });
    }

    // Always start off on General & Window
    try {
      localStorage.removeItem('nyx-settings-active-cat');
    } catch (e) {}
    switchCategory('general');
  }

  initSettingsCategoryNav();
});

function showUpdateBanner(info) {
  if (!info) info = { latestVersion: '4.1.0', releaseName: 'v4.1.0 Preview' };
  if (!info.force && !getSetting('show-update-popup')) return;
  const banner = document.getElementById('update-notification-banner');
  if (!banner) return;
  const verSpan = document.getElementById('update-banner-version');
  if (verSpan) verSpan.textContent = 'v' + (info.latestVersion || '4.1.0');
  banner.style.display = 'flex';

  const installBtn = document.getElementById('update-banner-install-btn');
  const viewBtn = document.getElementById('update-banner-view-btn');
  const dismissBtn = document.getElementById('update-banner-dismiss-btn');
  const bannerDesc = document.getElementById('update-banner-desc');
  const progressWrap = document.getElementById('update-banner-progress-wrap');

  if (info.downloadedPath) {
    if (installBtn) {
      installBtn.style.display = 'inline-flex';
      installBtn.disabled = false;
      installBtn.textContent = 'Restart & Install';
      installBtn.onclick = () => {
        if (window.api && window.api.installAppUpdate) window.api.installAppUpdate(info.downloadedPath);
      };
    }
    if (bannerDesc) {
      bannerDesc.textContent = 'Update is downloaded and ready to install.';
      bannerDesc.style.display = 'block';
    }
  } else if (info.downloadUrl && window.api && window.api.downloadAppUpdate) {
    if (installBtn) {
      installBtn.style.display = 'inline-flex';
      installBtn.disabled = false;
      installBtn.textContent = 'Update Now';
      installBtn.onclick = async () => {
        installBtn.disabled = true;
        installBtn.textContent = 'Downloading...';
        if (progressWrap) progressWrap.style.display = 'block';
        try {
          const dlRes = await window.api.downloadAppUpdate(info);
          installBtn.disabled = false;
          installBtn.textContent = 'Restart & Install';
          info.downloadedPath = dlRes.filePath;
          installBtn.onclick = () => {
            if (window.api && window.api.installAppUpdate) window.api.installAppUpdate(dlRes.filePath);
          };
          if (bannerDesc) {
            bannerDesc.textContent = 'Update downloaded! Click Restart & Install to apply.';
            bannerDesc.style.display = 'block';
          }
        } catch (err) {
          installBtn.disabled = false;
          installBtn.textContent = 'Retry Update';
          if (bannerDesc) {
            bannerDesc.textContent = 'Download failed: ' + err.message;
            bannerDesc.style.display = 'block';
          }
        }
      };
    }
  } else if (installBtn) {
    installBtn.style.display = 'none';
  }

  if (viewBtn) {
    viewBtn.onclick = () => {
      const url = info.releaseUrl || 'https://github.com/jt-ito/nyx-dlp/releases';
      if (window.api && window.api.openExternal) window.api.openExternal(url);
      else window.open(url, '_blank');
    };
  }

  if (dismissBtn) {
    dismissBtn.onclick = () => {
      banner.style.display = 'none';
    };
  }
}

window.showUpdateBanner = showUpdateBanner;
