const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcherApi', {
  getState: () => ipcRenderer.invoke('launcher:state'),
  ready: () => ipcRenderer.send('launcher:ready'),
  painted: () => ipcRenderer.send('launcher:painted'),
  onVisible: (callback) => ipcRenderer.on('launcher:visible', () => callback()),
  open: (id) => ipcRenderer.invoke('launcher:open', id),
  updateAll: () => ipcRenderer.invoke('launcher:update-all'),
  getSettings: (pin) => ipcRenderer.invoke('launcher:get-settings', pin),
  saveSettings: (pin, settings) => ipcRenderer.invoke('launcher:save-settings', { pin, settings }),
  quit: (pin) => ipcRenderer.invoke('launcher:quit', pin),
  wifiList: () => ipcRenderer.invoke('wifi:list'),
  wifiConnect: (ssid, password) => ipcRenderer.invoke('wifi:connect', { ssid, password }),
  onProgress: (callback) => ipcRenderer.on('launcher:progress', (_event, data) => callback(data)),
  home: () => ipcRenderer.invoke('launcher:home'),
  reload: () => ipcRenderer.invoke('launcher:reload'),
  onMode: (callback) => ipcRenderer.on('launcher:mode', (_event, data) => callback(data)),
  onChanged: (callback) => ipcRenderer.on('launcher:changed', () => callback()),
});
