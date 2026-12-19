'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('posSimulation', {
  status: () => ipcRenderer.invoke('pos-simulation:status'),
  enroll: (id, token) => ipcRenderer.invoke('pos-simulation:enroll', id, token),
  start: simulateTimeout => ipcRenderer.invoke('pos-simulation:start', simulateTimeout),
  stop: () => ipcRenderer.invoke('pos-simulation:stop'),
  identity: () => ipcRenderer.invoke('pos-simulation:identity'),
  release: (id, token) => ipcRenderer.invoke('pos-simulation:release', id, token),
});
