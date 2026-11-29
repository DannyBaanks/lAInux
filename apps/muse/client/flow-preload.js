'use strict';

// Minimal bridge for the Flow UI: the injected page code calls these to reach
// the main process. Nothing else of Electron (ipc, modules, credentials)
// reaches the page.
//
// Two groups, and the difference matters:
//   list/save   — the routines file in the profile (data the user owns).
//   flowOn/off  — the Flow switch. The page can ASK; the main process decides
//                 whether the caller is the operator (the switch is only ever
//                 flipped by a click in this shell, and main.js records it as
//                 set_by "desktop"). The page never writes flow.json itself.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__museFlowBrokerIPC__', {
  list: () => ipcRenderer.invoke('muse-flow:list'),
  save: (routines) => ipcRenderer.invoke('muse-flow:save', routines),
  // minutes is optional: main.js clamps it to the operator cap.
  flowOn: (minutes) => ipcRenderer.invoke('muse-flow:on', minutes),
  flowOff: () => ipcRenderer.invoke('muse-flow:off'),
});
