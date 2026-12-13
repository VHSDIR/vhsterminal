'use strict';

const { app, BrowserWindow, Menu, clipboard, ipcMain, session } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const pty = require('node-pty');

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// A terminal is text-only; software rendering avoids flaky GPU drivers, which
// can otherwise abort the whole app with "GPU process isn't usable".
app.disableHardwareAcceleration();

if (process.platform === 'linux') {
  // Some Linux GPU stacks fail to launch Chromium's separate GPU process. Run
  // that unused service in-process so the app can still start.
  app.commandLine.appendSwitch('in-process-gpu');
}

/** @type {BrowserWindow | null} */
let mainWindow = null;

/**
 * Live pseudo-terminal sessions, keyed by the renderer-generated session id.
 * @type {Map<string, import('node-pty').IPty>}
 */
const sessions = new Map();

/**
 * The last known working directory for each session. Kept after the shell
 * exits so a workspace snapshot can still be saved during shutdown.
 * @type {Map<string, string>}
 */
const sessionCwd = new Map();

/** @type {Map<string, number>} */
const sessionPids = new Map();

/** @type {object | null} */
let lastWorkspace = null;

const MAX_RESTORE_TABS = 32;

const MAX_ALIASES = 200;
const MAX_ALIAS_NAME = 64;
const MAX_ALIAS_COMMAND = 4096;
const ALIAS_FILE_NAME = '.vhs-aliases';
const ALIAS_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ESCAPED_SINGLE_QUOTE = "'\\''";
const ALIAS_FILE_HEADER = [
  '# VHS Terminal aliases',
  '# Managed in the app: Edit > Aliases… (Cmd/Ctrl+Shift+E).',
  '# Extra words typed after an alias are appended to its command, so',
  "#   alias gts='git status'   ->   gts README.md",
  '',
].join('\n');

/** The project folder (dev) or a writable fallback (packaged). */
function aliasesFile() {
  const override = process.env.VHS_ALIASES_FILE;
  if (typeof override === 'string' && override.trim()) {
    return path.resolve(override.trim());
  }

  // When the app is started from the repository (dev or packaged), keep the
  // aliases next to the project so every launch picks the same file up.
  const fromCwd = path.join(process.cwd(), ALIAS_FILE_NAME);
  if (fs.existsSync(fromCwd)) {
    return fromCwd;
  }

  if (!app.isPackaged) {
    return path.join(app.getAppPath(), ALIAS_FILE_NAME);
  }

  const nextToBinary = path.join(path.dirname(process.execPath), ALIAS_FILE_NAME);
  if (fs.existsSync(nextToBinary)) {
    return nextToBinary;
  }
  return path.join(app.getPath('userData'), ALIAS_FILE_NAME);
}

function workspaceFile() {
  return path.join(app.getPath('userData'), 'workspace.json');
}

function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, content);
  fs.renameSync(temp, file);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, ESCAPED_SINGLE_QUOTE)}'`;
}

function unquoteAliasValue(raw) {
  const value = String(raw || '').trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).split(ESCAPED_SINGLE_QUOTE).join("'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  }
  return value;
}

function sanitizeAliases(raw) {
  if (!Array.isArray(raw)) {
    return { error: 'The alias list is invalid.' };
  }
  if (raw.length > MAX_ALIASES) {
    return { error: `Too many aliases (limit ${MAX_ALIASES}).` };
  }

  const aliases = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      return { error: 'An alias entry is invalid.' };
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const command = typeof entry.command === 'string' ? entry.command.trim() : '';
    if (!name) {
      return { error: 'Every alias needs a name.' };
    }
    if (name.length > MAX_ALIAS_NAME || !ALIAS_NAME_RE.test(name)) {
      return { error: `Invalid alias name "${name}".` };
    }
    if (!command) {
      return { error: `Alias "${name}" needs a command.` };
    }
    if (command.length > MAX_ALIAS_COMMAND) {
      return { error: `The command for "${name}" is too long.` };
    }
    if (/[\r\n]/.test(command)) {
      return { error: `Alias "${name}" must stay on one line.` };
    }
    if (seen.has(name)) {
      return { error: `Duplicate alias "${name}".` };
    }
    seen.add(name);
    aliases.push({ name, command });
  }
  return { aliases };
}

function parseAliases(text) {
  const aliases = [];
  const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*alias\s+([A-Za-z_][A-Za-z0-9_.-]*)=(.*)$/.exec(line);
    if (!match || seen.has(match[1])) {
      continue;
    }
    const command = unquoteAliasValue(match[2]);
    if (!command) {
      continue;
    }
    seen.add(match[1]);
    aliases.push({ name: match[1], command });
    if (aliases.length >= MAX_ALIASES) {
      break;
    }
  }
  return aliases;
}

function renderAliases(aliases) {
  const lines = [
    '# VHS Terminal aliases',
    '# Managed in the app: Edit > Aliases… (Cmd/Ctrl+Shift+E).',
    '# Extra words typed after an alias are appended to its command.',
  ];
  for (const alias of aliases) {
    lines.push(`alias ${alias.name}=${shellQuote(alias.command)}`);
  }
  lines.push('');
  return lines.join('\n');
}

function ensureAliasesFile() {
  const file = aliasesFile();
  if (fs.existsSync(file)) {
    return file;
  }
  try {
    writeFileAtomic(file, ALIAS_FILE_HEADER);
  } catch (error) {
    console.error('VHS Terminal: unable to create the aliases file', error);
  }
  return file;
}

function loadAliases() {
  const file = aliasesFile();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    text = '';
  }
  return { ok: true, path: file, aliases: parseAliases(text) };
}

/**
 * Files sourced by every new shell. Bash gets an extra rcfile, zsh gets a
 * ZDOTDIR that forwards to the user's normal startup files first.
 */
function prepareShellBootstrap() {
  const dir = path.join(app.getPath('userData'), 'shell');
  const aliasSource = `if [ -r ${shellQuote(aliasesFile())} ]; then\n  . ${shellQuote(aliasesFile())}\nfi\n`;

  const bashRc = [
    '# Generated by VHS Terminal. Do not edit.',
    'if [ -r "$HOME/.bashrc" ]; then',
    '  . "$HOME/.bashrc"',
    'fi',
    aliasSource,
  ].join('\n');

  const zshRc = [
    '# Generated by VHS Terminal. Do not edit.',
    'if [ -n "${VHS_ORIGINAL_ZDOTDIR:-}" ] && [ -r "$VHS_ORIGINAL_ZDOTDIR/.zshrc" ]; then',
    '  . "$VHS_ORIGINAL_ZDOTDIR/.zshrc"',
    'elif [ -r "$HOME/.zshrc" ]; then',
    '  . "$HOME/.zshrc"',
    'fi',
    aliasSource,
  ].join('\n');

  const zshDir = path.join(dir, 'zsh');
  try {
    writeFileAtomic(path.join(dir, 'bashrc.sh'), bashRc);
    writeFileAtomic(path.join(zshDir, '.zshrc'), zshRc);
  } catch (error) {
    console.error('VHS Terminal: unable to write the shell bootstrap', error);
  }

  // Point zsh's other startup files at the user's originals so nothing is lost
  // when ZDOTDIR is redirected to our wrapper directory.
  const original = process.env.ZDOTDIR || os.homedir();
  for (const name of ['.zshenv', '.zprofile', '.zlogin', '.zlogout']) {
    const source = path.join(original, name);
    const target = path.join(zshDir, name);
    try {
      fs.rmSync(target, { force: true });
      if (fs.existsSync(source)) {
        fs.symlinkSync(source, target);
      }
    } catch {
      // Symlinks are best-effort; .zshrc still works without them.
    }
  }

  return { bashRc: path.join(dir, 'bashrc.sh'), zshDir };
}

function shellKind(shellPath) {
  let resolved = shellPath;
  try {
    resolved = fs.realpathSync(shellPath);
  } catch {
    // Fall back to the path we were given.
  }
  const base = path.basename(resolved).toLowerCase();
  if (base.includes('bash')) {
    return 'bash';
  }
  if (base.includes('zsh')) {
    return 'zsh';
  }
  return '';
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function resolveSessionCwd(sessionId, fallback = '') {
  if (!sessionId) {
    return fallback;
  }

  const proc = sessions.get(sessionId);
  const pid = proc ? proc.pid : sessionPids.get(sessionId);
  if (pid && process.platform === 'linux') {
    try {
      const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      if (cwd) {
        sessionCwd.set(sessionId, cwd);
        return cwd;
      }
    } catch {
      // The process is gone or not inspectable; use the cached value.
    }
  }

  return sessionCwd.get(sessionId) || fallback;
}

function sanitizeWorkspace(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  const tabs = Array.isArray(raw.tabs) ? raw.tabs.slice(0, MAX_RESTORE_TABS) : [];
  const cleaned = [];

  for (const tab of tabs) {
    if (!tab || typeof tab !== 'object') {
      continue;
    }
    const panes = (Array.isArray(tab.panes) ? tab.panes : []).slice(0, 2).map((pane) => {
      const source = pane && typeof pane === 'object' ? pane : {};
      return {
        cwd: typeof source.cwd === 'string' && source.cwd.length <= 4096 ? source.cwd : '',
        sessionId: text(source.sessionId, 128),
        shell: text(source.shell, 128),
      };
    });
    if (panes.length === 0) {
      continue;
    }
    cleaned.push({
      id: text(tab.id, 128) || `restored-${cleaned.length}`,
      title: text(tab.title, 200) || 'Terminal',
      customTitle: Boolean(tab.customTitle),
      activePane: clampInteger(tab.activePane, 0, panes.length - 1, 0),
      split: panes.length > 1,
      panes,
    });
  }

  return {
    version: 1,
    activeTabId: text(raw.activeTabId, 128),
    tabs: cleaned,
  };
}

function applyCwds(workspace) {
  if (!workspace) {
    return null;
  }
  for (const tab of workspace.tabs) {
    for (const pane of tab.panes) {
      if (!pane.sessionId) {
        continue;
      }
      const cwd = resolveSessionCwd(pane.sessionId, pane.cwd);
      if (cwd) {
        pane.cwd = cwd;
        sessionCwd.set(pane.sessionId, cwd);
      }
    }
  }
  return workspace;
}

function saveWorkspace(workspace) {
  const clean = applyCwds(sanitizeWorkspace(workspace));
  if (!clean) {
    return;
  }
  lastWorkspace = clean;

  const file = workspaceFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(clean, null, 2));
    fs.renameSync(temp, file);
  } catch (error) {
    console.error('VHS Terminal: unable to save workspace', error);
  }
}

function loadWorkspace() {
  try {
    const raw = fs.readFileSync(workspaceFile(), 'utf8');
    return sanitizeWorkspace(JSON.parse(raw));
  } catch {
    return null;
  }
}

function defaultShell() {
  if (isWindows) {
    return process.env.COMSPEC || 'powershell.exe';
  }
  return process.env.SHELL || (isMac ? '/bin/zsh' : '/bin/bash');
}

function send(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) {
    return;
  }
  contents.send(channel, payload);
}

function killAllSessions() {
  for (const [id, proc] of sessions) {
    const cwd = resolveSessionCwd(id);
    if (cwd) {
      sessionCwd.set(id, cwd);
    }
    try {
      proc.kill();
    } catch {
      // The process may already be gone; nothing to do.
    }
  }
  sessions.clear();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 640,
    minHeight: 420,
    title: 'VHS Terminal',
    backgroundColor: '#0b0d12',
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    autoHideMenuBar: !isMac,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Never let the renderer navigate away or spawn arbitrary windows.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  // A renderer reload or crash must not leave orphaned shells behind.
  mainWindow.webContents.on('did-start-loading', () => {
    killAllSessions();
  });
  mainWindow.webContents.on('render-process-gone', () => {
    killAllSessions();
  });

  mainWindow.on('closed', () => {
    killAllSessions();
    mainWindow = null;
  });
}

function buildMenu() {
  const action = (name) => () => send('menu:action', name);

  const template = [
    ...(isMac
      ? [
          {
            role: 'appMenu',
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Terminal',
          accelerator: 'CmdOrCtrl+Shift+T',
          click: action('new-tab'),
        },
        {
          label: 'Close Terminal',
          accelerator: 'CmdOrCtrl+Shift+W',
          click: action('close-tab'),
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        {
          label: 'Copy',
          accelerator: 'CmdOrCtrl+Shift+C',
          click: action('copy'),
        },
        {
          label: 'Paste',
          accelerator: 'CmdOrCtrl+Shift+V',
          click: action('paste'),
        },
        {
          label: 'Select All',
          accelerator: 'CmdOrCtrl+Shift+A',
          click: action('select-all'),
        },
        {
          label: 'Clear Terminal',
          accelerator: 'CmdOrCtrl+Shift+K',
          click: action('clear'),
        },
        { type: 'separator' },
        {
          label: 'Rename Terminal',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: action('rename-tab'),
        },
        {
          label: 'Restart Terminal',
          click: action('restart-tab'),
        },
        {
          label: 'Split / Unsplit Terminal',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: action('toggle-split'),
        },
        { type: 'separator' },
        {
          label: 'Aliases…',
          accelerator: 'CmdOrCtrl+Shift+E',
          click: action('edit-aliases'),
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Next Terminal',
          accelerator: 'Ctrl+Tab',
          click: action('next-tab'),
        },
        {
          label: 'Previous Terminal',
          accelerator: 'Ctrl+Shift+Tab',
          click: action('prev-tab'),
        },
        { type: 'separator' },
        {
          label: 'Tabs on Left',
          accelerator: 'CmdOrCtrl+Shift+1',
          click: action('position-left'),
        },
        {
          label: 'Tabs on Top',
          accelerator: 'CmdOrCtrl+Shift+2',
          click: action('position-top'),
        },
        {
          label: 'Tabs on Right',
          accelerator: 'CmdOrCtrl+Shift+3',
          click: action('position-right'),
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
    {
      role: 'windowMenu',
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  app.setName('VHS Terminal');

  ensureAliasesFile();
  prepareShellBootstrap();

  // Allow clipboard access from the local renderer, nothing else.
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
    const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write']);
    callback(allowed.has(permission));
  });

  registerIpcHandlers();
  buildMenu();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  killAllSessions();
  if (!isMac) {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (lastWorkspace) {
    saveWorkspace(lastWorkspace);
  }
  killAllSessions();
});

function registerIpcHandlers() {
  ipcMain.handle('pty:create', (event, options = {}) => {
    const id = typeof options.id === 'string' ? options.id : '';
    if (!id) {
      return { ok: false, error: 'A session id is required.' };
    }
    if (sessions.has(id)) {
      // Defensive: never let two shells share a session id.
      const previous = sessions.get(id);
      sessions.delete(id);
      try {
        previous.kill();
      } catch {
        // Already gone.
      }
    }

    const cols = clampInteger(options.cols, 2, 1000, 80);
    const rows = clampInteger(options.rows, 2, 1000, 24);
    const shellPath = typeof options.shell === 'string' && options.shell ? options.shell : defaultShell();
    let cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : os.homedir();
    if (!isDirectory(cwd)) {
      cwd = os.homedir();
    }

    // A dev harness may launch Electron with this set, which would make every
    // spawned shell behave as a node process instead of an interactive shell.
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    // Alias support: bash gets an rcfile that loads ~/.bashrc and then the
    // app's aliases; zsh gets a ZDOTDIR wrapper that does the same.
    const spawnArgs = [];
    const shellEnv = {};
    if (!isWindows) {
      const kind = shellKind(shellPath);
      if (kind) {
        const bootstrap = prepareShellBootstrap();
        if (kind === 'bash') {
          spawnArgs.push('--rcfile', bootstrap.bashRc);
        } else if (kind === 'zsh') {
          shellEnv.ZDOTDIR = bootstrap.zshDir;
          shellEnv.VHS_ORIGINAL_ZDOTDIR = process.env.ZDOTDIR || '';
        }
      }
    }

    let proc;
    try {
      proc = pty.spawn(shellPath, spawnArgs, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env: {
          ...env,
          ...shellEnv,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          TERM_PROGRAM: 'VHS Terminal',
        },
      });
    } catch (error) {
      return { ok: false, error: error.message };
    }

    sessions.set(id, proc);
    sessionCwd.set(id, cwd);
    sessionPids.set(id, proc.pid);

    proc.onData((data) => send('pty:data', { id, data }));
    proc.onExit(({ exitCode, signal }) => {
      // Ignore exits from a session that has already been replaced.
      if (sessions.get(id) !== proc) {
        return;
      }
      sessions.delete(id);
      send('pty:exit', { id, exitCode, signal });
    });

    return {
      ok: true,
      id,
      pid: proc.pid,
      shell: path.basename(shellPath),
      cwd,
    };
  });

  ipcMain.on('pty:write', (event, payload = {}) => {
    const proc = sessions.get(payload.id);
    if (proc && typeof payload.data === 'string') {
      proc.write(payload.data);
    }
  });

  ipcMain.on('pty:resize', (event, payload = {}) => {
    const proc = sessions.get(payload.id);
    if (!proc) {
      return;
    }
    const cols = clampInteger(payload.cols, 2, 1000, 80);
    const rows = clampInteger(payload.rows, 2, 1000, 24);
    try {
      proc.resize(cols, rows);
    } catch {
      // Ignore resize races while a process is exiting.
    }
  });

  ipcMain.on('pty:kill', (event, payload = {}) => {
    const proc = sessions.get(payload.id);
    if (!proc) {
      return;
    }
    const cwd = resolveSessionCwd(payload.id);
    if (cwd) {
      sessionCwd.set(payload.id, cwd);
    }
    sessions.delete(payload.id);
    try {
      proc.kill();
    } catch {
      // Already gone.
    }
  });

  ipcMain.handle('pty:cwd', (event, payload = {}) => {
    const id = typeof payload.id === 'string' ? payload.id : '';
    const cwd = resolveSessionCwd(id);
    return { ok: Boolean(cwd), cwd: cwd || '' };
  });

  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.handle('clipboard:write', (event, text) => {
    if (typeof text === 'string') {
      clipboard.writeText(text);
    }
  });

  ipcMain.handle('state:load', () => loadWorkspace());
  ipcMain.on('state:save', (event, workspace) => {
    saveWorkspace(workspace);
  });

  ipcMain.handle('aliases:load', () => loadAliases());
  ipcMain.handle('aliases:save', (event, aliases) => {
    const result = sanitizeAliases(aliases);
    if (result.error) {
      return { ok: false, error: result.error };
    }
    const file = aliasesFile();
    try {
      writeFileAtomic(file, renderAliases(result.aliases));
    } catch (error) {
      return { ok: false, error: `Unable to save aliases: ${error.message}` };
    }
    prepareShellBootstrap();
    return { ok: true, path: file, aliases: result.aliases };
  });

  ipcMain.on('tab:context-menu', (event, payload = {}) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }
    const tabId = typeof payload.tabId === 'string' ? payload.tabId : '';
    const split = Boolean(payload.split);
    const act = (action) => () => send('tab:action', { action, tabId });

    const menu = Menu.buildFromTemplate([
      { label: 'Set Title…', click: act('rename') },
      { label: split ? 'Unsplit Terminal' : 'Split Terminal', click: act(split ? 'unsplit' : 'split') },
      { type: 'separator' },
      { label: 'Restart Terminal', click: act('restart') },
      { label: 'Close Terminal', click: act('close') },
    ]);
    menu.popup({ window: mainWindow });
  });
}

function clampInteger(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}
