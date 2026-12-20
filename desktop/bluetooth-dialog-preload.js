const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bluetoothDialog', {
  onUpdate: (callback) => ipcRenderer.on('bluetooth-dialog:update', (_event, data) => callback(data)),
  respond: (response) => ipcRenderer.send('bluetooth-dialog:response', response),
});
