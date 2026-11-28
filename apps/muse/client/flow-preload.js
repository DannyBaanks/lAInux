'use strict';

// Minimal bridge for the Flow UI: the injected page code calls these to
// read/write the profile's flows.json through the main process. Nothing else
// of Electron (ipc, modules, credentials) reaches the page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__museFlowBrokerIPC__', {
  list: () => ipcRenderer.invoke('muse-flow:list'),
  save: (routines) => ipcRenderer.invoke('muse-flow:save', routines),
});
