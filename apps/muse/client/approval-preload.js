'use strict';

// Preload del diálogo de aprobación (approval-dialog.html).
//
// El diálogo corre con contextIsolation y sin Node: este puente es lo único
// que comunica con el proceso principal. La página solo puede hacer tres
// cosas: recibir los datos del diálogo (callback onData), responder con un
// clic ('allow' | 'deny' | 'turn' | 'timeout') y reportar su alto para que la
// ventana se ajuste al contenido (nada de espacio vacío).
//
// OJO: con contextIsolation el preload NO comparte globals con la página.
// El push de datos tiene que ir como callback a través de contextBridge;
// tocar window.museApprovalSetData desde aquí no llega a la página.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('museApproval', {
  onData: (callback) => ipcRenderer.on('muse-approval-data', (_event, data) => callback(data)),
  answer: (kind) => ipcRenderer.send('muse-approval-answer', kind),
  height: (value) => ipcRenderer.send('muse-approval-height', value),
});
