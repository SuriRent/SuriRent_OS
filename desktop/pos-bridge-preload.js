const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridgeApi', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  getInfo: () => ipcRenderer.invoke('get-info'),
  getOverview: () => ipcRenderer.invoke('get-overview'),
  saveAndStart: (input) => ipcRenderer.invoke('save-and-start', input),
  pairTerminal: (input) => ipcRenderer.invoke('pair-terminal', input),
  testTerminal: (address) => ipcRenderer.invoke('test-terminal', address),
  call: (method, path, body) => ipcRenderer.invoke('bridge-call', { method, path, body }),
  setAutostart: (enabled) => ipcRenderer.invoke('set-autostart', enabled),
  stop: () => ipcRenderer.invoke('stop'),
  onState: (callback) => ipcRenderer.on('state', (_event, state) => callback(state)),
});
