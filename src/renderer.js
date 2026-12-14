'use strict';

(() => {
  const { Terminal } = window;
  const FitAddon = window.FitAddon && window.FitAddon.FitAddon;

  const api = window.terminalAPI;
  const POSITIONS = new Set(['left', 'top', 'right']);
  const STORAGE_KEY = 'vhs.tabPosition';
  const MAX_SCROLLBACK = 10000;
  const SAVE_DELAY = 400;
  const MAX_RESTORE_TABS = 32;

  if (!Terminal || !FitAddon || !api) {
    document.body.textContent = 'VHS Terminal failed to load its dependencies.';
    return;
  }

  const els = {
    tabs: document.getElementById('tabs'),
    terminals: document.getElementById('terminals'),
    newTab: document.getElementById('new-tab'),
    emptyState: document.getElementById('empty-state'),
    emptyNew: document.getElementById('empty-new'),
    statusText: document.getElementById('status-text'),
    positionControls: document.getElementById('position-controls'),
    aliasesButton: document.getElementById('aliases-button'),
    aliasesDialog: document.getElementById('aliases-dialog'),
    aliasRows: document.getElementById('alias-rows'),
    aliasAdd: document.getElementById('alias-add'),
    aliasCancel: document.getElementById('alias-cancel'),
    aliasSave: document.getElementById('alias-save'),
    aliasPath: document.getElementById('alias-path'),
    aliasError: document.getElementById('alias-error'),
  };

  const state = {
    position: 'top',
    tabs: [],
    activeId: null,
    seq: 0,
    saveTimer: 0,
  };

  const THEME = {
    background: '#0b0d12',
    foreground: '#c9d3e6',
    cursor: '#7aa2f7',
    cursorAccent: '#0b0d12',
    selectionBackground: 'rgba(122, 162, 247, 0.30)',
    selectionForeground: '#e6ecfa',
    black: '#161a23',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
    white: '#c0caf5',
    brightBlack: '#565f89',
    brightRed: '#ff8fa3',
    brightGreen: '#b9f27c',
    brightYellow: '#f5c976',
    brightBlue: '#9ab8ff',
    brightMagenta: '#d0b3ff',
    brightCyan: '#a4e4ff',
    brightWhite: '#e8eeff',
  };

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function clampIndex(value, length) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) {
      return 0;
    }
    return Math.min(Math.max(parsed, 0), Math.max(length - 1, 0));
  }

  function nextId(prefix = 'term') {
    state.seq += 1;
    return `${prefix}-${Date.now().toString(36)}-${state.seq}`;
  }

  function findTab(id) {
    return state.tabs.find((tab) => tab.id === id) || null;
  }

  function findPaneBySession(sessionId) {
    if (!sessionId) {
      return null;
    }
    for (const tab of state.tabs) {
      for (const pane of tab.panes) {
        if (!pane.closed && pane.sessionId === sessionId) {
          return { tab, pane };
        }
      }
    }
    return null;
  }

  function activeTab() {
    return findTab(state.activeId);
  }

  function activePane(tab) {
    const target = tab || activeTab();
    if (!target) {
      return null;
    }
    return target.panes[target.activePane] || target.panes[0] || null;
  }

  function isActive(tab) {
    return Boolean(tab) && tab.id === state.activeId;
  }

  // ------------------------------------------------------------ persistence

  function snapshot() {
    return {
      version: 1,
      activeTabId: state.activeId || '',
      tabs: state.tabs
        .filter((tab) => !tab.closed)
        .map((tab) => ({
          id: tab.id,
          title: tab.title,
          customTitle: Boolean(tab.customTitle),
          activePane: tab.activePane,
          split: tab.panes.length > 1,
          panes: tab.panes
            .filter((pane) => !pane.closed)
            .map((pane) => ({
              cwd: pane.cwd || '',
              sessionId: pane.sessionId || '',
              shell: pane.shell || '',
            })),
        })),
    };
  }

  function scheduleSave() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
    }
    state.saveTimer = setTimeout(() => {
      state.saveTimer = 0;
      api.saveWorkspace(snapshot());
    }, SAVE_DELAY);
  }

  function saveNow() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    api.saveWorkspace(snapshot());
  }

  // ----------------------------------------------------------------- layout

  function isPaneVisible(pane) {
    return Boolean(pane) && !pane.closed && pane.el.isConnected && pane.el.offsetParent !== null;
  }

  function syncSize(pane) {
    if (!pane || pane.closed || !pane.alive || !pane.sessionId) {
      return;
    }
    api.resize(pane.sessionId, pane.term.cols || 80, pane.term.rows || 24);
  }

  function fitPane(pane) {
    if (!isPaneVisible(pane)) {
      return;
    }
    try {
      pane.fit.fit();
    } catch {
      // The view may be mid-layout; a later resize will fix it.
      return;
    }
    syncSize(pane);
  }

  function fitTab(tab) {
    if (!tab || tab.closed) {
      return;
    }
    for (const pane of tab.panes) {
      fitPane(pane);
    }
  }

  function scheduleFitTab(tab) {
    if (!tab || tab.closed || !isActive(tab)) {
      return;
    }
    if (tab.fitFrame) {
      cancelAnimationFrame(tab.fitFrame);
    }
    tab.fitFrame = requestAnimationFrame(() => {
      tab.fitFrame = 0;
      fitTab(tab);
    });
  }

  // ------------------------------------------------------------------ labels

  function setTabTitle(tab, title, options = {}) {
    const clean = String(title || '').replace(/\s+/g, ' ').trim() || 'Terminal';
    tab.title = clean;
    tab.titleEl.textContent = clean;
    tab.tabEl.title = clean;
    if (isActive(tab)) {
      updateStatus();
      document.title = `${clean} — VHS Terminal`;
    }
    if (!options.silent) {
      scheduleSave();
    }
  }

  function setTabState(tab) {
    const alive = tab.panes.some((pane) => pane.alive && !pane.closed);
    tab.tabEl.classList.toggle('dead', !alive);
    tab.dotEl.classList.toggle('alive', alive);
    if (isActive(tab)) {
      updateStatus();
    }
  }

  function updateStatus() {
    const tab = activeTab();
    if (!tab) {
      els.statusText.textContent = 'No active terminal';
      document.title = 'VHS Terminal';
      return;
    }

    const pane = activePane(tab);
    if (!pane) {
      els.statusText.textContent = `${tab.title}   ·   no shell`;
      document.title = `${tab.title} — VHS Terminal`;
      return;
    }

    const splitLabel = tab.panes.length > 1 ? ` [${tab.activePane + 1}/${tab.panes.length}]` : '';
    const parts = [`${pane.shell || 'terminal'}${splitLabel}`];
    if (pane.alive) {
      parts.push(`${pane.term.cols}×${pane.term.rows}`);
      if (pane.pid) {
        parts.push(`pid ${pane.pid}`);
      }
    } else {
      parts.push(pane.exitCode === null ? 'exited' : `exited (${pane.exitCode})`);
    }
    els.statusText.textContent = parts.join('   ·   ');
    document.title = `${tab.title} — VHS Terminal`;
  }

  function updateEmptyState() {
    const empty = state.tabs.length === 0;
    els.emptyState.hidden = !empty;
    els.newTab.classList.toggle('with-empty', empty);
  }

  function updatePaneFocus(tab) {
    const multiple = tab.panes.length > 1;
    tab.panes.forEach((pane, index) => {
      pane.el.classList.toggle('focused', multiple && index === tab.activePane);
    });
  }

  function setActivePane(tab, index, options = {}) {
    if (!tab || tab.closed || tab.panes.length === 0) {
      return;
    }
    tab.activePane = clampIndex(index, tab.panes.length);
    updatePaneFocus(tab);
    if (isActive(tab)) {
      updateStatus();
    }
    if (options.focus !== false) {
      const pane = tab.panes[tab.activePane];
      if (pane && !pane.closed) {
        pane.term.focus();
      }
    }
    if (options.persist !== false) {
      scheduleSave();
    }
  }

  function activateTab(tab) {
    if (!tab || tab.closed) {
      return;
    }
    state.activeId = tab.id;

    for (const other of state.tabs) {
      const active = other.id === tab.id;
      other.tabEl.classList.toggle('active', active);
      other.tabEl.setAttribute('aria-selected', active ? 'true' : 'false');
      other.tabEl.tabIndex = active ? 0 : -1;
      other.viewEl.hidden = !active;
      if (active) {
        other.tabEl.classList.remove('bell');
      }
    }

    tab.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateEmptyState();

    requestAnimationFrame(() => {
      if (tab.closed) {
        return;
      }
      fitTab(tab);
      updatePaneFocus(tab);
      const pane = activePane(tab);
      if (pane && !pane.closed && !tab.renameInput) {
        pane.term.focus();
      }
      updateStatus();
    });

    scheduleSave();
  }

  // ------------------------------------------------------------ shell panes

  async function spawnPane(tab, pane) {
    if (!pane || pane.closed) {
      return;
    }

    pane.spawnToken += 1;
    const token = pane.spawnToken;
    const sessionId = nextId('sess');
    pane.sessionId = sessionId;

    const result = await api
      .createSession({
        id: sessionId,
        cols: clamp(pane.term.cols || 80, 2, 1000),
        rows: clamp(pane.term.rows || 24, 2, 1000),
        cwd: pane.cwd || undefined,
      })
      .catch((error) => ({ ok: false, error: error && error.message ? error.message : String(error) }));

    if (pane.closed || token !== pane.spawnToken) {
      if (result && result.ok) {
        api.kill(sessionId);
      }
      return;
    }

    if (!result || !result.ok) {
      pane.alive = false;
      pane.exitCode = null;
      pane.sessionId = null;
      setTabState(tab);
      pane.term.write(
        `\r\n\x1b[38;5;203mUnable to start a shell${result && result.error ? `: ${result.error}` : '.'}\x1b[0m\r\n` +
          `\x1b[38;5;245mPress Enter to try again.\x1b[0m\r\n`,
      );
      if (isActive(tab)) {
        updateStatus();
      }
      return;
    }

    if (pane.sessionId !== sessionId) {
      // The shell exited before setup finished; onExit already handled it.
      return;
    }

    pane.alive = true;
    pane.exitCode = null;
    pane.pid = result.pid;
    pane.shell = result.shell || pane.shell || 'shell';
    pane.cwd = result.cwd || pane.cwd;
    setTabState(tab);
    updatePaneFocus(tab);

    if (!tab.customTitle) {
      setTabTitle(tab, result.shell || 'Terminal', { silent: true });
    }

    fitPane(pane);
    syncSize(pane);

    if (isActive(tab)) {
      updateStatus();
      if (!tab.renameInput) {
        pane.term.focus();
      }
    }
    scheduleSave();
  }

  function restartPane(tab, pane) {
    if (!pane || pane.closed) {
      return;
    }
    pane.spawnToken += 1;
    if (pane.sessionId) {
      api.kill(pane.sessionId);
    }
    pane.alive = false;
    pane.sessionId = null;
    pane.exitCode = null;
    pane.pid = null;
    pane.term.reset();
    setTabState(tab);
    spawnPane(tab, pane);
  }

  function parseOsc7Cwd(data) {
    if (typeof data !== 'string') {
      return '';
    }
    const match = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim());
    if (!match) {
      return '';
    }
    let cwd = match[1];
    try {
      cwd = decodeURIComponent(cwd);
    } catch {
      // Keep the raw path when it is not valid percent-encoding.
    }
    // Git Bash and Cygwin report /C:/Users/... on Windows.
    if (/^\/[A-Za-z]:\//.test(cwd)) {
      cwd = cwd.slice(1);
    }
    return cwd;
  }

  function createPane(tab) {
    const el = document.createElement('div');
    el.className = 'pane';

    const termEl = document.createElement('div');
    termEl.className = 'pane-term';
    el.append(termEl);

    const term = new Terminal({
      allowTransparency: false,
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily:
        '"JetBrains Mono", "Fira Code", "Cascadia Code", "SFMono-Regular", Menlo, Consolas, "DejaVu Sans Mono", monospace',
      fontSize: 13,
      fontWeight: '400',
      fontWeightBold: '600',
      letterSpacing: 0,
      lineHeight: 1.22,
      scrollback: MAX_SCROLLBACK,
      smoothScrollDuration: 0,
      theme: THEME,
    });

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') {
        return true;
      }

      // Copy selection to clipboard when Enter is pressed (common terminal behavior).
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        const selection = term.getSelection();
        if (selection) {
          api.writeClipboard(selection);
          term.clearSelection();
          return false;
        }
      }

      // Shift+Insert pastes clipboard content.
      if (event.key === 'Insert' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        api.readClipboard().then((text) => {
          if (typeof text === 'string' && text.length > 0) {
            term.paste(text);
          }
        }).catch(() => {
          // Clipboard access can fail; ignore.
        });
        return false;
      }

      return true;
    });

    const fit = new FitAddon();
    term.loadAddon(fit);

    const pane = {
      id: nextId('pane'),
      tabId: tab.id,
      sessionId: null,
      spawnToken: 0,
      alive: false,
      exitCode: null,
      pid: null,
      cwd: '',
      shell: '',
      closed: false,
      term,
      fit,
      el,
      termEl,
      observer: null,
    };

    term.onData((data) => {
      if (!pane.alive || !pane.sessionId) {
        if (data.includes('\r') || data.includes('\n')) {
          restartPane(tab, pane);
        }
        return;
      }
      api.write(pane.sessionId, data);
    });

    term.onResize(({ cols, rows }) => {
      if (pane.alive && pane.sessionId) {
        api.resize(pane.sessionId, cols, rows);
      }
      if (isActive(tab)) {
        updateStatus();
      }
    });

    term.onTitleChange((title) => {
      if (!tab.customTitle && title && title.trim() && tab.panes[tab.activePane] === pane) {
        setTabTitle(tab, title);
      }
    });

    term.onBell(() => {
      if (!isActive(tab)) {
        tab.tabEl.classList.add('bell');
      }
    });

    el.addEventListener('mousedown', () => {
      if (!tab.closed) {
        setActivePane(tab, tab.panes.indexOf(pane), { focus: false });
      }
    });
    el.addEventListener('focusin', () => {
      if (!tab.closed) {
        setActivePane(tab, tab.panes.indexOf(pane), { focus: false, persist: false });
      }
    });

    // OSC 7 is emitted by many shells and gives us a portable cwd signal.
    try {
      term.parser.registerOscHandler(7, (data) => {
        const cwd = parseOsc7Cwd(data);
        if (cwd) {
          pane.cwd = cwd;
          scheduleSave();
        }
        return true;
      });
    } catch {
      // Older xterm builds may not expose the parser; /proc fallback still works.
    }

    return pane;
  }

  function mountPane(tab, pane) {
    tab.panesEl.append(pane.el);
    pane.term.open(pane.termEl);
    pane.observer = new ResizeObserver(() => scheduleFitTab(tab));
    pane.observer.observe(pane.termEl);
  }

  function destroyPane(pane) {
    if (!pane || pane.closed) {
      return;
    }
    pane.closed = true;
    pane.spawnToken += 1;
    if (pane.sessionId) {
      api.kill(pane.sessionId);
      pane.sessionId = null;
    }
    if (pane.observer) {
      pane.observer.disconnect();
      pane.observer = null;
    }
    try {
      pane.term.dispose();
    } catch {
      // Ignore double-dispose races.
    }
    pane.el.remove();
  }

  // -------------------------------------------------------------------- tabs

  function createTab(options = {}) {
    const saved = options.restore || null;

    let id = nextId();
    if (saved && typeof saved.id === 'string' && saved.id && !findTab(saved.id)) {
      id = saved.id;
    }

    const tabEl = document.createElement('div');
    tabEl.className = 'tab';
    tabEl.dataset.id = id;
    tabEl.setAttribute('role', 'tab');
    tabEl.setAttribute('aria-selected', 'false');
    tabEl.tabIndex = -1;

    const dotEl = document.createElement('span');
    dotEl.className = 'tab-dot';
    dotEl.setAttribute('aria-hidden', 'true');

    const titleEl = document.createElement('span');
    titleEl.className = 'tab-title';

    const splitEl = document.createElement('span');
    splitEl.className = 'tab-split';
    splitEl.title = 'Split terminal';
    splitEl.setAttribute('aria-hidden', 'true');
    splitEl.innerHTML =
      '<svg viewBox="0 0 12 12"><rect x="1.5" y="1.5" width="9" height="9" rx="1" /><path d="M6 1.5v9" /></svg>';

    const closeEl = document.createElement('button');
    closeEl.type = 'button';
    closeEl.className = 'tab-close';
    closeEl.title = 'Close terminal';
    closeEl.setAttribute('aria-label', 'Close terminal');
    closeEl.innerHTML =
      '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.4 1.4 8.6 8.6M8.6 1.4 1.4 8.6" /></svg>';

    tabEl.append(dotEl, titleEl, splitEl, closeEl);

    const viewEl = document.createElement('div');
    viewEl.className = 'terminal-view';
    viewEl.hidden = true;

    const panesEl = document.createElement('div');
    panesEl.className = 'panes';
    viewEl.append(panesEl);

    const tab = {
      id,
      title: 'Terminal',
      customTitle: false,
      activePane: 0,
      closed: false,
      fitFrame: 0,
      tabEl,
      dotEl,
      titleEl,
      splitEl,
      viewEl,
      panesEl,
      panes: [],
    };

    const savedPanes =
      saved && Array.isArray(saved.panes) && saved.panes.length > 0 ? saved.panes.slice(0, 2) : [null];

    for (const savedPane of savedPanes) {
      const pane = createPane(tab);
      if (savedPane) {
        pane.cwd = typeof savedPane.cwd === 'string' ? savedPane.cwd : '';
        pane.shell = typeof savedPane.shell === 'string' ? savedPane.shell : '';
      }
      tab.panes.push(pane);
    }

    tab.viewEl.classList.toggle('split', tab.panes.length > 1);
    tab.tabEl.classList.toggle('split', tab.panes.length > 1);

    state.tabs.push(tab);
    els.tabs.append(tabEl);
    els.terminals.append(viewEl);

    for (const pane of tab.panes) {
      mountPane(tab, pane);
    }

    if (saved && saved.customTitle) {
      tab.customTitle = true;
      setTabTitle(tab, saved.title, { silent: true });
    } else if (saved && saved.title) {
      setTabTitle(tab, saved.title, { silent: true });
    } else {
      setTabTitle(tab, 'Terminal', { silent: true });
    }

    tab.activePane = saved ? clampIndex(saved.activePane, tab.panes.length) : 0;

    tabEl.addEventListener('click', (event) => {
      if (event.target.closest('.tab-close')) {
        return;
      }
      activateTab(tab);
    });
    tabEl.addEventListener('auxclick', (event) => {
      if (event.button === 1) {
        event.preventDefault();
        closeTab(tab);
      }
    });
    tabEl.addEventListener('keydown', (event) => {
      if (event.target !== tabEl) {
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activateTab(tab);
      } else if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault();
        closeTab(tab);
      }
    });
    tabEl.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      activateTab(tab);
      api.showTabMenu({ tabId: tab.id, split: tab.panes.length > 1 });
    });
    titleEl.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      beginRename(tab);
    });
    closeEl.addEventListener('click', (event) => {
      event.stopPropagation();
      closeTab(tab);
    });

    activateTab(tab);
    for (const pane of tab.panes) {
      spawnPane(tab, pane);
    }

    updateEmptyState();
    scheduleSave();
    return tab;
  }

  async function splitTab(tab) {
    if (!tab || tab.closed || tab.panes.length >= 2) {
      return;
    }

    const source = activePane(tab);
    let cwd = source ? source.cwd : '';
    if (source && source.sessionId) {
      const resolved = await api.getCwd(source.sessionId).catch(() => null);
      if (resolved && resolved.cwd) {
        cwd = resolved.cwd;
      }
    }

    if (tab.closed || tab.panes.length >= 2) {
      return;
    }

    const pane = createPane(tab);
    pane.cwd = cwd;
    pane.shell = source ? source.shell : '';
    tab.panes.push(pane);
    mountPane(tab, pane);

    tab.activePane = tab.panes.length - 1;
    tab.viewEl.classList.add('split');
    tab.tabEl.classList.add('split');
    updatePaneFocus(tab);

    spawnPane(tab, pane);
    if (isActive(tab)) {
      requestAnimationFrame(() => {
        if (!tab.closed) {
          fitTab(tab);
          pane.term.focus();
        }
      });
    }

    setTabState(tab);
    updateStatus();
    scheduleSave();
  }

  function unsplitTab(tab) {
    if (!tab || tab.closed || tab.panes.length < 2) {
      return;
    }

    const keep = tab.panes[clampIndex(tab.activePane, tab.panes.length)] || tab.panes[0];
    for (const pane of tab.panes) {
      if (pane !== keep) {
        destroyPane(pane);
      }
    }

    tab.panes = [keep];
    tab.activePane = 0;
    tab.viewEl.classList.remove('split');
    tab.tabEl.classList.remove('split');
    updatePaneFocus(tab);

    if (isActive(tab)) {
      requestAnimationFrame(() => {
        if (!tab.closed) {
          fitTab(tab);
          keep.term.focus();
        }
      });
    }

    updateStatus();
    scheduleSave();
  }

  function toggleSplit(tab) {
    if (!tab || tab.closed) {
      return;
    }
    if (tab.panes.length > 1) {
      unsplitTab(tab);
    } else {
      splitTab(tab);
    }
  }

  function closeTab(tab) {
    if (!tab || tab.closed) {
      return;
    }

    tab.closed = true;
    const index = state.tabs.indexOf(tab);
    if (index === -1) {
      return;
    }
    state.tabs.splice(index, 1);

    for (const pane of tab.panes) {
      destroyPane(pane);
    }
    if (tab.fitFrame) {
      cancelAnimationFrame(tab.fitFrame);
    }
    tab.tabEl.remove();
    tab.viewEl.remove();

    if (state.activeId === tab.id) {
      state.activeId = null;
      const next = state.tabs[Math.min(index, state.tabs.length - 1)];
      if (next) {
        activateTab(next);
      } else {
        updateStatus();
      }
    }

    updateEmptyState();
    scheduleSave();
  }

  // ---------------------------------------------------------------- aliases

  let aliasesOpen = false;
  let statusFlashTimer = 0;

  function flashStatus(message) {
    els.statusText.textContent = message;
    clearTimeout(statusFlashTimer);
    statusFlashTimer = setTimeout(() => {
      statusFlashTimer = 0;
      updateStatus();
    }, 2800);
  }

  function showAliasError(message) {
    els.aliasError.textContent = message;
    els.aliasError.hidden = !message;
  }

  function hideAliasError() {
    els.aliasError.textContent = '';
    els.aliasError.hidden = true;
  }

  function addAliasRow(alias = {}) {
    const row = document.createElement('div');
    row.className = 'alias-row';

    const name = document.createElement('input');
    name.type = 'text';
    name.className = 'alias-name';
    name.placeholder = 'name';
    name.setAttribute('autocomplete', 'off');
    name.setAttribute('spellcheck', 'false');
    name.value = typeof alias.name === 'string' ? alias.name : '';

    const equals = document.createElement('span');
    equals.className = 'alias-eq';
    equals.textContent = '=';

    const command = document.createElement('input');
    command.type = 'text';
    command.className = 'alias-command';
    command.placeholder = 'command, e.g. git status';
    command.setAttribute('autocomplete', 'off');
    command.setAttribute('spellcheck', 'false');
    command.value = typeof alias.command === 'string' ? alias.command : '';

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'alias-remove';
    remove.title = 'Remove alias';
    remove.setAttribute('aria-label', 'Remove alias');
    remove.textContent = '×';

    remove.addEventListener('click', () => {
      row.remove();
      hideAliasError();
      if (!els.aliasRows.children.length) {
        addAliasRow();
      }
    });

    name.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        command.focus();
      }
    });

    command.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') {
        return;
      }
      event.preventDefault();
      const next = row.nextElementSibling;
      if (next) {
        next.querySelector('.alias-name').focus();
      } else {
        const added = addAliasRow();
        added.querySelector('.alias-name').focus();
      }
    });

    row.append(name, equals, command, remove);
    els.aliasRows.append(row);
    return row;
  }

  async function openAliases() {
    if (aliasesOpen) {
      return;
    }
    aliasesOpen = true;
    hideAliasError();
    els.aliasRows.replaceChildren();
    els.aliasesDialog.hidden = false;

    let result = null;
    try {
      result = await api.loadAliases();
    } catch {
      result = null;
    }
    if (!aliasesOpen) {
      return;
    }

    els.aliasPath.textContent = result && result.path ? result.path : '';
    const aliases = result && Array.isArray(result.aliases) ? result.aliases : [];
    for (const alias of aliases) {
      addAliasRow(alias);
    }
    if (!els.aliasRows.children.length) {
      addAliasRow();
    }

    const first = els.aliasRows.querySelector('.alias-name');
    if (first) {
      first.focus();
      first.select();
    }
  }

  function closeAliases() {
    if (!aliasesOpen) {
      return;
    }
    aliasesOpen = false;
    els.aliasesDialog.hidden = true;
    els.aliasRows.replaceChildren();
    els.aliasSave.disabled = false;

    const pane = activePane();
    if (pane && !pane.closed) {
      pane.term.focus();
    }
  }

  function collectAliases() {
    const aliases = [];
    const seen = new Set();
    const rows = [...els.aliasRows.querySelectorAll('.alias-row')];

    for (const row of rows) {
      const name = row.querySelector('.alias-name').value.trim();
      const command = row.querySelector('.alias-command').value.trim();
      if (!name && !command) {
        continue;
      }
      if (!name) {
        return { error: 'Every alias needs a name.' };
      }
      if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) {
        return { error: `Invalid alias name "${name}".` };
      }
      if (!command) {
        return { error: `Alias "${name}" needs a command.` };
      }
      if (seen.has(name)) {
        return { error: `Duplicate alias "${name}".` };
      }
      seen.add(name);
      aliases.push({ name, command });
    }

    return { aliases };
  }

  async function saveAliases() {
    const collected = collectAliases();
    if (collected.error) {
      showAliasError(collected.error);
      return;
    }

    els.aliasSave.disabled = true;
    let result = null;
    try {
      result = await api.saveAliases(collected.aliases);
    } catch (error) {
      result = { ok: false, error: error && error.message ? error.message : String(error) };
    }
    els.aliasSave.disabled = false;

    if (!result || !result.ok) {
      showAliasError((result && result.error) || 'Unable to save aliases.');
      return;
    }

    closeAliases();
    const count = collected.aliases.length;
    flashStatus(
      count === 0
        ? 'Aliases cleared — new terminals start without app aliases'
        : `Saved ${count} alias${count === 1 ? '' : 'es'} — new terminals will use them`,
    );
  }

  // ---------------------------------------------------------------- actions

  function setPosition(position, options = {}) {
    if (!POSITIONS.has(position)) {
      return;
    }

    state.position = position;
    document.body.dataset.position = position;

    if (options.persist !== false) {
      try {
        localStorage.setItem(STORAGE_KEY, position);
      } catch {
        // Storage may be unavailable; the choice still applies this session.
      }
    }

    for (const button of els.positionControls.querySelectorAll('button[data-position]')) {
      button.setAttribute('aria-pressed', button.dataset.position === position ? 'true' : 'false');
    }

    scheduleFitTab(activeTab());
  }

  function beginRename(tab) {
    if (!tab || tab.closed || tab.renameInput) {
      return;
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tab-rename';
    input.value = tab.title;
    input.setAttribute('aria-label', 'Terminal name');
    input.spellcheck = false;

    tab.renameInput = input;
    tab.titleEl.hidden = true;
    tab.titleEl.after(input);
    input.focus();
    input.select();

    let finished = false;
    const finish = (commit) => {
      if (finished) {
        return;
      }
      finished = true;

      const value = input.value.trim();
      input.remove();
      tab.titleEl.hidden = false;
      tab.renameInput = null;

      if (commit && !tab.closed) {
        tab.customTitle = true;
        setTabTitle(tab, value || tab.shell || 'Terminal');
        scheduleSave();
      }
      if (!tab.closed) {
        const pane = activePane(tab);
        if (pane) {
          pane.term.focus();
        }
      }
    };

    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        finish(true);
      } else if (event.key === 'Escape') {
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (event) => event.stopPropagation());
    input.addEventListener('dblclick', (event) => event.stopPropagation());
  }

  async function copySelection() {
    const pane = activePane();
    if (!pane) {
      return;
    }
    const selection = pane.term.getSelection();
    if (selection) {
      await api.writeClipboard(selection);
    }
  }

  async function pasteClipboard() {
    const pane = activePane();
    if (!pane) {
      return;
    }
    const text = await api.readClipboard();
    if (typeof text === 'string' && text.length > 0) {
      pane.term.paste(text);
    }
  }

  function handleMenuAction(action) {
    const tab = activeTab();
    const pane = tab ? activePane(tab) : null;
    switch (action) {
      case 'new-tab':
        createTab();
        break;
      case 'close-tab':
        closeTab(tab);
        break;
      case 'next-tab':
        cycleTab(1);
        break;
      case 'prev-tab':
        cycleTab(-1);
        break;
      case 'position-left':
        setPosition('left');
        break;
      case 'position-top':
        setPosition('top');
        break;
      case 'position-right':
        setPosition('right');
        break;
      case 'copy':
        copySelection();
        break;
      case 'paste':
        pasteClipboard();
        break;
      case 'select-all':
        if (pane) {
          pane.term.selectAll();
        }
        break;
      case 'clear':
        if (pane) {
          pane.term.clear();
        }
        break;
      case 'rename-tab':
        beginRename(tab);
        break;
      case 'restart-tab':
        if (pane) {
          restartPane(tab, pane);
        }
        break;
      case 'toggle-split':
        toggleSplit(tab);
        break;
      case 'edit-aliases':
        openAliases();
        break;
      default:
        break;
    }
  }

  function handleTabAction(payload) {
    if (!payload || typeof payload !== 'object') {
      return;
    }
    const tab = findTab(payload.tabId) || activeTab();
    if (!tab || tab.closed) {
      return;
    }
    switch (payload.action) {
      case 'rename':
        activateTab(tab);
        beginRename(tab);
        break;
      case 'split':
        splitTab(tab);
        break;
      case 'unsplit':
        unsplitTab(tab);
        break;
      case 'restart':
        restartPane(tab, activePane(tab));
        break;
      case 'close':
        closeTab(tab);
        break;
      default:
        break;
    }
  }

  function cycleTab(direction) {
    if (state.tabs.length < 2) {
      return;
    }
    const index = state.tabs.findIndex((tab) => tab.id === state.activeId);
    const next = (index + direction + state.tabs.length) % state.tabs.length;
    activateTab(state.tabs[next]);
  }

  // ------------------------------------------------------------------ boot

  async function restoreWorkspace() {
    let workspace = null;
    try {
      workspace = await api.loadWorkspace();
    } catch {
      workspace = null;
    }

    const savedTabs =
      workspace && Array.isArray(workspace.tabs) ? workspace.tabs.slice(0, MAX_RESTORE_TABS) : [];

    if (savedTabs.length === 0) {
      createTab();
      return;
    }

    for (const saved of savedTabs) {
      createTab({ restore: saved });
    }

    const target = (workspace.activeTabId && findTab(workspace.activeTabId)) || state.tabs[0];
    if (target) {
      activateTab(target);
    }
    updateEmptyState();
    scheduleSave();
  }

  let storedPosition = 'top';
  try {
    storedPosition = localStorage.getItem(STORAGE_KEY) || 'top';
  } catch {
    storedPosition = 'top';
  }
  if (!POSITIONS.has(storedPosition)) {
    storedPosition = 'top';
  }
  setPosition(storedPosition, { persist: false });

  els.newTab.addEventListener('click', () => createTab());
  els.emptyNew.addEventListener('click', () => createTab());

  els.aliasesButton.addEventListener('click', () => openAliases());
  els.aliasAdd.addEventListener('click', () => {
    const row = addAliasRow();
    row.querySelector('.alias-name').focus();
  });
  els.aliasCancel.addEventListener('click', closeAliases);
  els.aliasSave.addEventListener('click', saveAliases);
  els.aliasesDialog.addEventListener('mousedown', (event) => {
    if (event.target === els.aliasesDialog) {
      closeAliases();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (aliasesOpen && event.key === 'Escape') {
      event.preventDefault();
      closeAliases();
    }
  });

  els.positionControls.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-position]');
    if (button) {
      setPosition(button.dataset.position);
    }
  });

  api.onData(({ id, data }) => {
    const hit = findPaneBySession(id);
    if (hit && typeof data === 'string') {
      hit.pane.term.write(data);
    }
  });

  api.onExit(({ id, exitCode }) => {
    const hit = findPaneBySession(id);
    if (!hit) {
      return;
    }
    const { tab, pane } = hit;
    pane.alive = false;
    pane.sessionId = null;
    pane.exitCode = Number.isInteger(exitCode) ? exitCode : null;
    pane.pid = null;
    setTabState(tab);

    const detail = pane.exitCode === null ? 'Process exited' : `Process exited with code ${pane.exitCode}`;
    pane.term.write(`\r\n\x1b[38;5;245m[${detail} — press Enter to restart]\x1b[0m\r\n`);

    if (isActive(tab)) {
      updateStatus();
    }
    scheduleSave();
  });

  api.onMenuAction(handleMenuAction);
  api.onTabAction(handleTabAction);

  window.addEventListener('resize', () => {
    const tab = activeTab();
    if (tab) {
      fitTab(tab);
    }
  });

  window.addEventListener('pagehide', () => saveNow());

  updateEmptyState();
  restoreWorkspace();
})();
