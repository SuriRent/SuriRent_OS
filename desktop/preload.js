const { contextBridge, ipcRenderer } = require('electron');

if (location.origin === 'https://app.surirent.sr' && window === window.top) {
  contextBridge.exposeInMainWorld('surirentDesktop', {
    push: {
      status: () => ipcRenderer.invoke('desktop-push:status'),
      enable: () => ipcRenderer.invoke('desktop-push:enable'),
      disable: () => ipcRenderer.invoke('desktop-push:disable'),
      test: () => ipcRenderer.invoke('desktop-push:test'),
    },
  });
}
