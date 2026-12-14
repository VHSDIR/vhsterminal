# VHS Terminal

A multi-terminal desktop application built with Electron. Open as many shells
as you need and move the tab strip to the **left**, **top**, or **right** side
of the window.

## Features

- Real interactive shells powered by [`node-pty`](https://github.com/microsoft/node-pty)
  and [`xterm.js`](https://xtermjs.org/)
- Unlimited terminal tabs: create, rename, restart, and close
- Workspace restore: open tabs, custom titles, split layouts, and each shell's
  working directory are saved and reopened on launch
- Split a tab into two side-by-side shells and merge them back when you are done
- Right-click a tab for Set Title…, Split/Unsplit, Restart, and Close
- Tab bar position: left, top, or right (persisted between launches)
- Live tab titles from shell title escape sequences (with manual rename)
- Clipboard copy/paste that respects xterm selection and bracketed paste
- Process exit reporting with one-key restart (press Enter in a dead terminal)
- Notification dot when a background terminal rings its bell
- Dark UI with a matching terminal color theme and a VCR OSD Mono wordmark

## Requirements

- **Node.js 22.12 or newer** (needed to install and package Electron 45)
- Linux, macOS, or Windows with a desktop session

`npm install` rebuilds `node-pty` against the installed Electron version
automatically. Native build tools (`python3`, `make`, `g++`) are required on
Linux if no prebuilt binary is available.

## Run

```bash
npm install
npm start
```

The first `npm start` may download the Electron binary if it was not fetched
during install.

## Keyboard shortcuts

| Action                   | Shortcut             |
| ------------------------ | -------------------- |
| New terminal             | `Ctrl/Cmd+Shift+T`   |
| Close terminal           | `Ctrl/Cmd+Shift+W`   |
| Next terminal            | `Ctrl+Tab`           |
| Previous terminal        | `Ctrl+Shift+Tab`     |
| Copy selection           | `Ctrl/Cmd+Shift+C`   |
| Paste                    | `Ctrl/Cmd+Shift+V`   |
| Copy selected text       | `Enter` (when text is selected) |
| Paste (terminal-style)   | `Shift+Insert`       |
| Select all               | `Ctrl/Cmd+Shift+A`   |
| Clear terminal           | `Ctrl/Cmd+Shift+K`   |
| Rename terminal          | `Ctrl/Cmd+Shift+R`   |
| Split / unsplit terminal | `Ctrl/Cmd+Shift+D`   |
| Tabs on left             | `Ctrl/Cmd+Shift+1`   |
| Tabs on top              | `Ctrl/Cmd+Shift+2`   |
| Tabs on right            | `Ctrl/Cmd+Shift+3`   |

The same actions are available from the application menu, and the tab position
can also be changed with the buttons in the status bar.

## Project layout

```
main.js              Electron main process: window, menu, PTY sessions, IPC
preload.js           Sandboxed bridge exposed as window.terminalAPI
src/index.html       Application shell
src/styles.css       Tab bar / layout / status bar styles
src/renderer.js      Tab management, split panes, xterm instances, persistence
VCR_OSD_MONO_1.001.ttf   Retro display font for the empty-state wordmark
icon.png             Window and installer icon
```

Sessions live in the main process; the renderer only talks to them through the
`terminalAPI` bridge (`contextIsolation: true`, `nodeIntegration: false`).
Workspace state is stored as `workspace.json` in the Electron user-data folder.

## Package

```bash
npm run dist      # single executable for the current platform (AppImage on Linux, portable .exe on Windows)
npm run dist:dir  # unpacked app directory, useful for quick checks
```

Artifacts are written to `dist/` (e.g. `dist/vhsterminal` on Linux).
