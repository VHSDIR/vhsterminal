# VHS Terminal — specification

## Goal
Desktop multi-terminal app that can host many real shells in one window, with a tab
strip that can be moved, persistent workspace state, and simple per-tab layout
controls.

## Platform / tech
- Electron desktop app (Linux/macOS/Windows target, Linux-first in this repo).
- Main process owns PTY processes; renderer only does UI.
- Terminal emulation: `xterm.js` (`@xterm/xterm` + `@xterm/addon-fit`).
- Real shells: `node-pty`.
- No app framework in renderer; plain HTML/CSS/JS loaded from `src/`.
- Security: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`,
  minimal preload bridge (`window.terminalAPI`), CSP in `index.html`,
  navigation/window-open blocked, IPC payloads validated/clamped.

## UI layout
- One window with three regions: tab bar, terminal area, status bar.
- Tab bar position is switchable: `left`, `top`, or `right`.
- Position is changed from View menu, keyboard shortcuts, or status-bar buttons.
- Position choice is persisted (`localStorage`, key `vhs.tabPosition`).
- Empty state shows a VCR OSD Mono "VHS" mark and a New Terminal action.
- Dark theme tuned to match the xterm palette.

## Tabs and terminals
- A tab represents one logical terminal workspace and contains 1 or 2 panes.
- Actions: create, close, switch, next/previous, rename, restart.
- Tab title comes from shell title escape sequences unless the user sets a custom
  title. Custom titles are marked and persisted.
- A small status dot shows alive/exited/bell state; dead tabs can be restarted
  by pressing Enter in the dead terminal.
- Middle-click on a tab closes it.
- Double-click title starts inline rename. Enter commits, Escape cancels.
- The active terminal is fitted on resize; inactive hidden views are fitted when
  activated.

## Split terminals
- A tab can be split into two side-by-side panes (`Split / Unsplit Terminal`).
- Each pane is an independent PTY session (own shell, cwd, pid, scrollback).
- New split starts in the active pane's current working directory.
- Focus follows click/focusin; status bar shows the active pane (`[1/2]` or `[2/2]`).
- Unsplit keeps the focused pane and closes the other session.
- Responsive rule: narrow windows stack split panes vertically.

## Context menu (right click on tab)
Native Electron menu with:
- Set Title…
- Split Terminal / Unsplit Terminal (label depends on state)
- Restart Terminal
- Close Terminal

## Menus / shortcuts
- New Terminal: `Ctrl/Cmd+Shift+T`
- Close Terminal: `Ctrl/Cmd+Shift+W`
- Next / Previous: `Ctrl+Tab` / `Ctrl+Shift+Tab`
- Copy / Paste / Select All / Clear: `Ctrl/Cmd+Shift+C/V/A/K`
- `Enter` with text selected: copy selection to clipboard (selection cleared)
- `Shift+Insert`: paste clipboard
- Rename Terminal: `Ctrl/Cmd+Shift+R`
- Split / Unsplit: `Ctrl/Cmd+Shift+D`
- Tabs Left / Top / Right: `Ctrl/Cmd+Shift+1/2/3`
- Aliases editor: `Ctrl/Cmd+Shift+E`

## Session model
- Renderer generates unique IDs (`term-*` for tabs, `sess-*` for PTY sessions).
- Main keeps `Map<sessionId, IPty>` and a last-known cwd/pid cache.
- PTY spawn: user's default shell (`SHELL` / `COMSPEC`), `xterm-256color`,
  cols/rows from fit addon, cwd defaults to home; invalid cwd falls back to home.
- `ELECTRON_RUN_AS_NODE` is removed from spawned shell env.
- Main forwards PTY data/exit to renderer by session id.
- Late exit events from replaced sessions are ignored.
- Renderer reload/crash and window close kill all live sessions.

## Workspace persistence
- Saved as `workspace.json` in Electron `userData`
  (`~/.config/VHS Terminal/workspace.json` on Linux).
- Saved on tab changes (debounced), on pagehide, and before quit.
- Restore runs on startup (and after renderer reload) by creating tabs/panes and
  spawning shells with restored cwd.
- Workspace shape (logical):
  - `version`
  - `activeTabId`
  - `tabs[]`: `id`, `title`, `customTitle`, `activePane`, `split`, `panes[]`
  - `panes[]`: `cwd`, `sessionId`, `shell`
- Main resolves the real cwd from `/proc/<pid>/cwd` on Linux when saving, falling
  back to cached/last-known cwd. Missing cwd restores to home.
- Restored tab/pane counts are capped (defensive limit).

## Shell aliases (app-managed)
- Purpose: aliases that survive terminal restarts and are available in every new
  shell started by the app.
- Stored in a gitignored file in the repo/project context: `.vhs-aliases`
  (path can be overridden with `VHS_ALIASES_FILE`).
- File format is plain shell alias syntax, e.g.:
  `alias gts='git status'`
- Alias arguments work naturally because shell aliases append trailing words:
  defining `gts='git status'` means `gts README.md` runs `git status README.md`.
- The app provides an "Aliases…" dialog (menu + status-bar button) to add/edit/remove
  rows (name + command). Names are validated (`[A-Za-z_][A-Za-z0-9_.-]*`), duplicates
  rejected, values are single-line and shell-quoted when saved.
- Injection into new shells:
  - Bash: spawn with `--rcfile <userData>/shell/bashrc.sh`; that rcfile sources
    `~/.bashrc` first, then `.vhs-aliases`.
  - Zsh: spawn with `ZDOTDIR=<userData>/shell/zsh` and a generated `.zshrc` that
    sources the user's original zshrc first, then `.vhs-aliases`; common zsh startup
    files are symlinked back to the original ZDOTDIR/home.
  - Existing user rc files remain the primary config; app aliases are additive.
- New/changed aliases apply to newly opened terminals (existing shells keep their
  already-loaded environment).

## Main process responsibilities
- Create BrowserWindow and load `src/index.html`.
- Build application menu and forward actions to renderer.
- Own PTY lifecycle (create/write/resize/kill/cwd).
- Read/write clipboard via IPC.
- Load/save workspace and aliases files.
- Show native tab context menu and emit selected action.
- Disable hardware acceleration / use in-process GPU mode on Linux for stability.

## Renderer responsibilities
- Render tabs, panes, empty state, status bar, aliases dialog.
- Create xterm instances and FitAddon, wire input/output/resize/title/bell.
- Track active tab/pane, focus, split layout, rename state.
- Maintain workspace snapshot and request saves.
- Handle menu/context-menu actions from main.

## Config Files
- `.vhs-aliases` — project-local, gitignored alias definitions (runtime data).
- `workspace.json` in userData — persisted runtime workspace (not in repo).

## Packaging
- `electron-builder` config in `package.json`.
- Scripts: `start`, `dist:dir`, `dist`.
- `npm run dist` builds a single executable for the current platform:
  Linux = AppImage (`dist/vhsterminal`), Windows = portable exe (`dist/vhsterminal.exe`).
- Packaged files include main/preload/src/icon/font.
- Native dependency `node-pty` is rebuilt for Electron via postinstall/rebuild.
