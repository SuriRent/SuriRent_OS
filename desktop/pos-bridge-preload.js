const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridgeApi', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveAndStart: (input) => ipcRenderer.invoke('save-and-start', input),
  pairTerminal: (input) => ipcRenderer.invoke('pair-terminal', input),
  stop: () => ipcRenderer.invoke('stop'),
  onState: (callback) => ipcRenderer.on('state', (_event, state) => callback(state)),
});
