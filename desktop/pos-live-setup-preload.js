'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('posLiveSetup', {
  preview: ipcRenderer.sendSync('pos-live-setup:environment') === 'preview',
  status: () => ipcRenderer.invoke('pos-live-setup:status'),
  terminalLoad: () => ipcRenderer.invoke('pos-live-setup:terminal-load'),
  terminalSave: (address, port, name) => ipcRenderer.invoke('pos-live-setup:terminal-save', address, port, name),
  terminalCheck: () => ipcRenderer.invoke('pos-live-setup:terminal-check'),
  terminalAuthCheck: () => ipcRenderer.invoke('pos-live-setup:terminal-auth-check'),
  terminalPairingStatus: () => ipcRenderer.invoke('pos-live-setup:terminal-pairing-status'),
  terminalPair: (code, replaceExisting = false) => ipcRenderer.invoke('pos-live-setup:terminal-pair', code, replaceExisting),
  enroll: (id, token) => ipcRenderer.invoke('pos-live-setup:enroll', id, token),
  checkConnection: () => ipcRenderer.invoke('pos-live-setup:check'),
  startPresence: () => ipcRenderer.invoke('pos-live-setup:start-presence'),
  stopPresence: () => ipcRenderer.invoke('pos-live-setup:stop-presence'),
  startPayments: () => ipcRenderer.invoke('pos-live-setup:start-payments'),
  stopPayments: () => ipcRenderer.invoke('pos-live-setup:stop-payments'),
  identity: () => ipcRenderer.invoke('pos-live-setup:identity'),
  recoveryCandidates: () => ipcRenderer.invoke('pos-live-setup:recovery-candidates'),
  preparedInvoices: after => ipcRenderer.invoke('pos-live-setup:prepared-invoices', after),
  inspectPreparedInvoice: identity => ipcRenderer.invoke('pos-live-setup:inspect-prepared-invoice', identity),
  inspectLocalRecovery: identity => ipcRenderer.invoke('pos-live-setup:inspect-local-recovery', identity),
  reportLocalRecovery: (identity, outcome) => ipcRenderer.invoke('pos-live-setup:report-local-recovery', identity, outcome),
  reportLocalFollowUp: (identity, outcome) => ipcRenderer.invoke('pos-live-setup:report-local-follow-up', identity, outcome),
  checkPendingStatus: identity => ipcRenderer.invoke('pos-live-setup:check-pending-status', identity),
  release: (id, token) => ipcRenderer.invoke('pos-live-setup:release', id, token),
});
