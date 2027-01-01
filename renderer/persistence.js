/* ── Form field persistence ────────────────────────────── */
(function () {
  function fkey(id) { return 'field:' + id; }

  // Text inputs — save on every keystroke
  const TEXT_IDS = [
    'ls-output',    'ls-cookies', 'ls-concurrent',
    'ls-duration',  'ls-twitch-token', 'ls-live-edge', 'ls-proxy',
    'yd-output',    'yd-cookies',    'yd-concurrent',
    'batch-output', 'batch-cookies', 'batch-concurrent',
    'm3-output',    'm3-cookies',
    'gdl-output',   'gdl-cookies',
    'sp-output',
    'dup-dir',
    'concat-output-dir',
    'mg-output-dir', 'mg-overlap-sec',
    'dep-bgutil-port',
    'dep-bgutil-url',
    'ntf-storage-threshold',
    'discord-download-dir',
    'discord-def-concurrent',
    'history-exclude-sites'
  ];

  // Select dropdowns — save on change
  const SELECT_IDS = [
    'ls-quality', 'ls-client', 'ls-container',
    'yd-format',
    'yd-container', 'yd-client',
    'batch-format', 'batch-container', 'batch-client',
    'm3-codec', 'm3-container',
    'ls-engine',
    'gdl-filetypes',
    'dep-ffmpeg-version',
    'concat-quality',
    'mg-overlap-mode',
    'enc-quality',
    'history-retention',
    'download-duplicates',
    'discord-def-format',
    'discord-def-container'
  ];

  // Checkboxes on the tool tabs (not settings-page toggles) — save on change
  const CHECK_IDS = [
    'batch-rest', 'batch-skip-live', 'm3-encode', 'gdl-meta', 'dup-subfolders', 'dup-keep-first',
    'ls-ignore-ssl', 'ls-low-latency',
    'ls-use-cookies', 'ls-from-start', 'ls-wait', 'yd-use-cookies', 'batch-use-cookies', 'm3-use-cookies', 'gdl-use-cookies',
    'ia-noderive', 'ia-resumable', 'ia-skip-existing', 'concat-force', 'concat-mkv', 'mg-force',
    'yd-auto-repair', 'batch-auto-repair', 'm3-auto-repair', 'm3-native-hls', 'm3-auto-title',
    'yd-dl-subs', 'yd-embed-subs', 'yd-dl-chat', 'yd-dl-comments', 'yd-dl-desc', 'yd-dl-title', 'yd-dl-thumb', 'yd-embed-thumb', 'yd-twitch-sub-only', 'yd-skip-download', 'yd-get-url',
    'batch-dl-subs', 'batch-embed-subs', 'batch-dl-chat', 'batch-dl-comments', 'batch-dl-desc', 'batch-dl-title', 'batch-dl-thumb', 'batch-embed-thumb', 'batch-twitch-sub-only', 'batch-skip-download',
    'yd-auto-presets-toggle', 'discord-def-subs', 'discord-def-thumb', 'discord-def-desc', 'discord-def-autorepair', 'discord-def-cookies'
  ];

  TEXT_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const v = localStorage.getItem(fkey(id));
    if (v !== null && v !== 'undefined' && v !== 'null') {
      el.value = v;
    } else if (v === 'undefined' || v === 'null') {
      localStorage.removeItem(fkey(id));
    }
    el.addEventListener('input', () => localStorage.setItem(fkey(id), el.value));
  });

  SELECT_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const v = localStorage.getItem(fkey(id));
    if (v !== null && [...el.options].some(o => o.value === v)) el.value = v;
    el.addEventListener('change', () => localStorage.setItem(fkey(id), el.value));
  });

  CHECK_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const v = localStorage.getItem(fkey(id));
    // Default overrides for checkboxes that should be ON out of the box
    const defaults = {
      'batch-rest': true,
      'ls-use-cookies': true,
      'yd-use-cookies': true,
      'batch-use-cookies': true,
      'm3-use-cookies': true,
      'gdl-use-cookies': true,
      'm3-auto-title': true,
      'yd-dl-subs': true,
      'yd-embed-subs': true,
      'yd-dl-thumb': true,
      'yd-embed-thumb': true,
      'yd-twitch-sub-only': true,
      'batch-dl-subs': true,
      'batch-embed-subs': true,
      'batch-dl-thumb': true,
      'batch-embed-thumb': true,
      'batch-twitch-sub-only': true,
      'yd-auto-presets-toggle': true,
      'discord-def-subs': true,
      'discord-def-thumb': true,
      'discord-def-autorepair': true
    };
    const isHidden = (typeof SETTINGS_MAP !== 'undefined' && SETTINGS_MAP['show-' + id] && typeof getSetting === 'function') ? !getSetting('show-' + id) : false;
    if (el.disabled || isHidden) {
      el.disabled = true;
      el.checked = false;
    } else {
      el.checked = v !== null ? v === 'true' : (defaults[id] ?? false);
    }
    el.dispatchEvent(new Event('change'));
    el.addEventListener('change', () => localStorage.setItem(fkey(id), el.checked));
  });

})();

