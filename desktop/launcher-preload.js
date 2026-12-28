const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcherApi', {
  getState: () => ipcRenderer.invoke('launcher:state'),
  open: (id) => ipcRenderer.invoke('launcher:open', id),
  updateAll: () => ipcRenderer.invoke('launcher:update-all'),
  getSettings: (pin) => ipcRenderer.invoke('launcher:get-settings', pin),
  saveSettings: (pin, settings) => ipcRenderer.invoke('launcher:save-settings', { pin, settings }),
  quit: (pin) => ipcRenderer.invoke('launcher:quit', pin),
  onProgress: (callback) => ipcRenderer.on('launcher:progress', (_event, data) => callback(data)),
  onChanged: (callback) => ipcRenderer.on('launcher:changed', () => callback()),
});
