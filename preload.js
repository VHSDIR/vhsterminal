'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Subscribe to a main-process event and return an unsubscribe function.
 * @param {string} channel
 * @param {(payload: any) => void} callback
 */
function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('terminalAPI', {
  createSession: (options) => ipcRenderer.invoke('pty:create', options),
  write: (id, data) => ipcRenderer.send('pty:write', { id, data }),
  resize: (id, cols, rows) => ipcRenderer.send('pty:resize', { id, cols, rows }),
  kill: (id) => ipcRenderer.send('pty:kill', { id }),
  getCwd: (id) => ipcRenderer.invoke('pty:cwd', { id }),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  writeClipboard: (text) => ipcRenderer.invoke('clipboard:write', text),
  loadWorkspace: () => ipcRenderer.invoke('state:load'),
  saveWorkspace: (workspace) => ipcRenderer.send('state:save', workspace),
  loadAliases: () => ipcRenderer.invoke('aliases:load'),
  saveAliases: (aliases) => ipcRenderer.invoke('aliases:save', aliases),
  showTabMenu: (payload) => ipcRenderer.send('tab:context-menu', payload),
  onData: (callback) => subscribe('pty:data', callback),
  onExit: (callback) => subscribe('pty:exit', callback),
  onMenuAction: (callback) => subscribe('menu:action', callback),
  onTabAction: (callback) => subscribe('tab:action', callback),
});
