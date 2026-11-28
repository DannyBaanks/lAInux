'use strict';

// Tests for the redesigned approval dialog (approval-dialog.html +
// approval-preload.js + approval-dialog.js): structure, mouse-only
// behaviour, visual language (dark theme, neon green accent), and that the
// dialog never loads external resources.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'approval-dialog.html'), 'utf8');
const preload = fs.readFileSync(path.join(__dirname, '..', 'approval-preload.js'), 'utf8');
const dialogJs = fs.readFileSync(path.join(__dirname, '..', 'approval-dialog.js'), 'utf8');

test('el diálogo tiene todos los elementos (título, comando, meta, botones, cuenta atrás)', () => {
  for (const id of ['dlg-title', 'dlg-command', 'dlg-meta', 'dlg-turn', 'dlg-countdown', 'btn-deny', 'btn-allow', 'btn-turn']) {
    assert.ok(html.includes(`id="${id}"`), `falta #${id}`);
  }
  assert.ok(html.includes('Rechazar'));
  assert.ok(html.includes('Permitir'));
  assert.ok(html.includes('Aprobar todo este turno'));
});

test('solo ratón: el teclado está anulado y los botones no son enfocables', () => {
  assert.ok(html.includes("addEventListener('keydown'"));
  assert.ok(html.includes('preventDefault'));
  assert.ok(html.includes('stopPropagation'));
  // Los tres botones llevan tabindex="-1": ni Tab ni Enter/Space llegan a ellos.
  const tabindexes = html.match(/tabindex="-1"/g) || [];
  assert.equal(tabindexes.length, 3);
  // Sin autofocus en ningún sitio.
  assert.ok(!html.includes('autofocus'));
});

test('lenguaje visual Flow: oscuro + verde neón, comando con scroll', () => {
  assert.ok(html.includes('#0b0b0f'), 'fondo oscuro de la app');
  assert.ok(html.includes('#39ff88'), 'acento verde neón');
  assert.ok(html.includes('overflow: auto') || html.includes('overflow:auto'), 'el comando hace scroll si es largo');
  assert.ok(html.includes('max-height: 220px'), 'el bloque del comando tiene altura máxima');
  assert.ok(html.includes('monospace'), 'el comando va en monoespaciada');
  assert.ok(html.includes('Se niega solo en'), 'la cuenta atrás del auto-deny es visible');
});

test('el diálogo no carga recursos externos', () => {
  assert.ok(!html.includes('src="http'), 'sin scripts externos');
  assert.ok(!html.includes('href="http'), 'sin estilos externos');
  assert.ok(!html.includes('<img'), 'sin imágenes externas');
});

test('el preload solo expone responder y recibir datos', () => {
  assert.ok(preload.includes('contextBridge.exposeInMainWorld'));
  assert.ok(preload.includes('museApproval'));
  assert.ok(preload.includes("ipcRenderer.send('muse-approval-answer'"));
  assert.ok(preload.includes("ipcRenderer.on('muse-approval-data'"));
  assert.ok(!preload.includes('nodeIntegration'));
});

test('la lógica del diálogo: ventana Electron, foco con xdotool, timeout y cierre = negar', () => {
  assert.ok(dialogJs.includes('new BrowserWindow'));
  assert.ok(dialogJs.includes('approval-dialog.html'));
  assert.ok(dialogJs.includes('approval-preload.js'));
  assert.ok(dialogJs.includes('contextIsolation: true'));
  assert.ok(dialogJs.includes('nodeIntegration: false'));
  assert.ok(dialogJs.includes('getactivewindow'), 'captura la ventana anterior');
  assert.ok(dialogJs.includes('windowactivate'), 'devuelve el foco');
  assert.ok(dialogJs.includes("reason: 'timeout'"), 'el timeout niega');
  assert.ok(dialogJs.includes("reason: 'closed'"), 'cerrar la ventana niega');
  assert.ok(dialogJs.includes("reason: 'cancelled'"), 'la cancelación niega');
  assert.ok(dialogJs.includes('muse-approval-answer'), 'responde por IPC');
});
