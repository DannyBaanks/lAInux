'use strict';

// Preload del diálogo de aprobación (approval-dialog.html).
//
// El diálogo corre con contextIsolation y sin Node: este puente es lo único
// que comunica con el proceso principal. La página solo puede hacer dos
// cosas: recibir los datos del diálogo y responder con un clic
// ('allow' | 'deny' | 'turn' | 'timeout'). No expone nada más, y el teclado
// ya está anulado en la propia página.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('museApproval', {
  answer: (kind) => ipcRenderer.send('muse-approval-answer', kind),
});

ipcRenderer.on('muse-approval-data', (_event, data) => {
  if (typeof window.museApprovalSetData === 'function') window.museApprovalSetData(data);
});
