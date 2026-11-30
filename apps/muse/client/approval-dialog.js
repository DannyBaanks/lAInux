'use strict';

// Approval dialog (main process): a small Electron window instead of a
// flat zenity box, with the same visual language as the Flow picker
// (dark app theme, neon green accent, scrollable command, discreet folder
// + request fingerprint, clear Permitir/Rechazar buttons).
//
// Mouse-only, as agreed: the dialog page swallows every key event and its
// buttons are not keyboard-focusable, so only a real mouse click answers.
// On top of that, this module hands the keyboard focus back to the window
// the operator was using (xdotool, same trick as ask-dialog.js) as soon as
// the dialog appears. Without xdotool the page-level swallow still holds.
//
// Fail-closed: close the window, timeout, load failure or an aborted
// request all resolve to deny. The caller (approval-desktop.js in the
// daemon) falls back to zenity when the shell cannot show this dialog.
const { BrowserWindow, ipcMain } = require('electron');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const DIALOG_HTML = path.join(__dirname, 'approval-dialog.html');
const PRELOAD = path.join(__dirname, 'approval-preload.js');

function activeWindowId() {
  try {
    const result = spawnSync('xdotool', ['getactivewindow'], { encoding: 'utf8', timeout: 2000 });
    if (result.status === 0 && /^\d+$/.test(result.stdout.trim())) return result.stdout.trim();
  } catch { /* no xdotool: the page still swallows the keyboard */ }
  return null;
}

function activateWindow(id) {
  if (!id) return false;
  try { return spawnSync('xdotool', ['windowactivate', '--sync', id], { timeout: 2000 }).status === 0; }
  catch { return false; }
}

// data: { title, question?, action?, rows?, detail?, folder?, digest?, turnOffered, timeoutMs }
// Resolves { approved: true, scope: 'once' | 'turn' } or
// { approved: false, reason: 'timeout' | 'closed' | 'cancelled' | 'load-failed' }.
function showApprovalDialog(parent, data, { timeoutMs = 110000, signal } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const previous = activeWindowId();
    const win = new BrowserWindow({
      width: 620,
      height: 420,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      title: data.title || 'Muse pide permiso',
      backgroundColor: '#121216',
      parent: parent || undefined,
      webPreferences: {
        preload: PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
      },
    });
    const timer = setTimeout(() => done({ approved: false, reason: 'timeout' }), timeoutMs);
    const onAnswer = (_event, kind) => {
      if (kind === 'allow') done({ approved: true, scope: 'once' });
      else if (kind === 'turn') done({ approved: true, scope: 'turn' });
      else if (kind === 'timeout') done({ approved: false, reason: 'timeout' });
      else done({ approved: false, scope: 'once' });
    };
    // The page reports its content height right after rendering: size the
    // window to it (clamped) so the card never floats in an empty box.
    const onHeight = (_event, value) => {
      if (settled || !Number.isFinite(Number(value))) return;
      try {
        win.setContentSize(620, Math.max(300, Math.min(780, Math.ceil(Number(value)) + 20)));
        win.center();
      } catch { /* window already gone */ }
    };
    const onClosed = () => done({ approved: false, reason: 'closed' });
    const onAbort = () => done({ approved: false, reason: 'cancelled' });
    let reveal = null;
    function cleanup() {
      clearTimeout(timer);
      ipcMain.removeListener('muse-approval-answer', onAnswer);
      ipcMain.removeListener('muse-approval-height', onHeight);
      if (reveal) ipcMain.removeListener('muse-approval-height', reveal);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { if (!win.isDestroyed()) win.destroy(); } catch { /* already gone */ }
    }
    ipcMain.on('muse-approval-answer', onAnswer);
    ipcMain.on('muse-approval-height', onHeight);
    win.on('closed', onClosed);
    if (signal) {
      if (signal.aborted) { done({ approved: false, reason: 'cancelled' }); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    win.loadFile(DIALOG_HTML).catch(() => done({ approved: false, reason: 'load-failed' }));
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('muse-approval-data', { ...data, timeoutMs });
      // Reveal once the page has reported its height (or shortly after, if
      // that message never comes) so the first paint is already well sized.
      reveal = () => {
        if (settled) return;
        ipcMain.removeListener('muse-approval-height', reveal);
        try { win.show(); win.focus(); } catch { return; }
        // Mouse-only: hand the keyboard back to the operator's window.
        if (previous) { try { activateWindow(previous); } catch { /* best effort */ } }
      };
      ipcMain.on('muse-approval-height', reveal);
      setTimeout(() => { if (reveal) reveal(); }, 400);
    });
  });
}

module.exports = { showApprovalDialog, activeWindowId, activateWindow };
