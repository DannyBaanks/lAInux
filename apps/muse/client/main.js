// Muse (Meta) — native Linux shell (lAInux corpus).
// v0: the official Muse web app in a first-class window: isolated profile,
// no Electron fingerprint, login (auth.meta.com / accountscenter) inside the
// window, auth popups allowed. The protocol-native client (edge-chat WS,
// native composer) grows inside this same shell.
const { app, BrowserWindow, Menu, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('os');
const path = require('path');
const { startCredentialBroker } = require('./broker');
const { showApprovalDialog } = require('./approval-dialog');
const {
  acquireColdLease,
  coldLeaseSession,
  noiseNotaryToken,
  noiseToken,
  standardSession,
} = require('../daemon/lib/credentials');
const { TurnApproval } = require('../daemon/lib/turn-approval');
const { FlowMode } = require('../daemon/lib/flow');
const { defaultStateDirectory } = require('../daemon/lib/workspace-authority');
const { FlowStore } = require('./flow-store');

const PROFILE = process.env.MUSE_PROFILE || path.join(
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
  'muse-desktop'
);
const PARTITION = 'persist:muse';
const HOME_URL = 'https://muse.ai/';

// ---- Flow picker: optional layer over the official web app (not a fork) ----
// main.js reads the routine definitions + the turn/flow status and injects
// flow-inject.js into the page. The page's own composer + send button do
// the work; the injection only adds the button and the picker. If the
// injection fails, the app works exactly as before (fail-closed).
const FLOW_DEFAULTS = path.join(__dirname, 'flows.json');
const FLOW_INJECT = path.join(__dirname, 'flow-inject.js');

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Read-only: the picker shows whether a turn/flow is active; it never
// writes these files (only the operator can switch them on).
function flowStatus() {
  const stateDir = defaultStateDirectory();
  let turn = { active: false };
  let flow = { active: false };
  try { turn = new TurnApproval({ file: path.join(stateDir, 'turn.json') }).status(); } catch { /* off */ }
  try { flow = new FlowMode({ file: path.join(stateDir, 'flow.json') }).status(); } catch { /* off */ }
  return { turn, flow };
}

const flowStore = () => new FlowStore({ profileDir: PROFILE, templateFile: FLOW_DEFAULTS });

function flowConfig() {
  const store = flowStore();
  let loaded = { routines: [], source: 'template' };
  try { store.ensure(); loaded = store.load(); } catch (error) {
    console.error('[muse-flow] no se pudo leer flows.json:', error.message);
  }
  return {
    builtIns: [],
    customs: loaded.routines || [],
    status: flowStatus(),
    flowsPathLabel: store.file,
  };
}

// The page reads/writes routines through the preload bridge; the handlers
// live here (main process), validated and atomic via FlowStore.
ipcMain.handle('muse-flow:list', () => flowStore().load());
ipcMain.handle('muse-flow:save', (_event, routines) => flowStore().save(routines));

async function installFlow(win) {
  if (!win || win.isDestroyed()) return;
  let code;
  try { code = fs.readFileSync(FLOW_INJECT, 'utf8'); } catch (error) {
    console.error('[muse-flow] no se pudo leer flow-inject.js:', error.message);
    return;
  }
  const config = flowConfig();
  const script = `window.__MUSE_FLOW_CONFIG__ = ${JSON.stringify(config)};\n${code}\n;window.__museFlow ? window.__museFlow.status() : { installed: false };`;
  try {
    const status = await win.webContents.executeJavaScript(script, true);
    console.log('[muse-flow]', JSON.stringify(status));
  } catch (error) {
    console.error('[muse-flow] inyección falló:', error.message);
  }
}

app.setName('muse-desktop');
app.setPath('userData', PROFILE);

const META_DOMAINS = [
  /(^|\.)muse\.ai$/i, /(^|\.)meta\.ai$/i, /(^|\.)meta\.com$/i,
  /(^|\.)facebook\.com$/i, /(^|\.)instagram\.com$/i,
  /(^|\.)fbcdn\.net$/i, /(^|\.)cdninstagram\.com$/i, /(^|\.)whatsapp\.net$/i,
];
const isMetaHost = (u) => {
  try { const h = new URL(u).hostname; return META_DOMAINS.some((r) => r.test(h)); }
  catch { return false; }
};

function cleanUA(ua) {
  return ua
    .replace(/ muse-desktop\/[0-9.]+/i, '')
    .replace(/ Electron\/[0-9.]+/i, '')
    .replace(/\s{2,}/g, ' ');
}

function hardenSession(ses) {
  ses.setUserAgent(cleanUA(ses.getUserAgent()));
  const allowed = new Set([
    'media', 'notifications', 'clipboard-read',
    'clipboard-sanitized-write', 'fullscreen', 'pointerLock',
  ]);
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const url = (details && details.requestingUrl) || (wc && wc.getURL && wc.getURL()) || '';
    cb(allowed.has(permission) && isMetaHost(url));
  });
}

function makeWindow(url) {
  const w = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    title: 'Muse',
    icon: path.join(__dirname, 'muse.png'),
    autoHideMenuBar: true,
    backgroundColor: '#0b0b0f',
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      preload: path.join(__dirname, 'flow-preload.js'),
    },
  });
  hardenSession(w.webContents.session);
  // Auth flows (facebook login, accountscenter) open popups — keep them
  // in-app on the same persistent partition so the session sticks.
  w.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: {
      width: 520,
      height: 720,
      autoHideMenuBar: true,
      backgroundColor: '#0b0b0f',
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    },
  }));
  w.webContents.on('did-fail-load', (_e, code, desc, failedUrl) => {
    console.error('[muse] load failed', code, desc, failedUrl);
  });
  // (Re)install the Flow picker on every page load and SPA navigation.
  // The injected script guards against double installation.
  w.webContents.on('did-finish-load', () => installFlow(w));
  w.webContents.on('did-navigate-in-page', () => installFlow(w));
  w.loadURL(url);
  return w;
}

let win = null;

async function hatchFetch(input, init = {}) {
  if (!win || win.isDestroyed()) throw new Error('Muse window is not ready');
  const { signal: _signal, ...options } = init;
  const script = `(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);
    try {
      const response = await fetch(${JSON.stringify(input)}, {
        ...${JSON.stringify(options)},
        signal: controller.signal,
      });
      return { status: response.status, ok: response.ok, text: await response.text() };
    } finally {
      clearTimeout(timer);
    }
  })()`;
  const result = await win.webContents.executeJavaScript(script, true);
  return {
    status: result.status,
    ok: result.ok,
    text: async () => result.text,
  };
}

async function handleBrokerRequest(method, params, signal) {
  switch (method) {
    case 'session.status':
      return { ready: app.isReady(), partition: PARTITION, url: win?.webContents.getURL() ?? null };
    case 'approval.ask':
      // The daemon's desktop approval channel: a styled mouse-only dialog
      // in this shell. Falls back to zenity daemon-side when this errors.
      return showApprovalDialog(win, params, { timeoutMs: params.timeoutMs ?? 110000, signal });
    case 'credentials.standardSession':
      return standardSession(hatchFetch, params);
    case 'credentials.coldLease':
      return acquireColdLease(hatchFetch, { timeoutMs: 90000 });
    case 'credentials.coldSession':
      return coldLeaseSession(hatchFetch, params.vmId);
    case 'credentials.token':
      return noiseToken(hatchFetch, params);
    case 'credentials.notary':
      return noiseNotaryToken(hatchFetch, params.vmName);
    default:
      throw new Error(`Unknown Muse broker method: ${method}`);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let broker = null;

  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      broker = await startCredentialBroker({ profile: PROFILE, handler: handleBrokerRequest });
      console.log('[muse] local credential broker ready');
    } catch (error) {
      console.error('[muse] credential broker failed:', error.message);
    }
    win = makeWindow(HOME_URL);
  });

  app.on('before-quit', () => {
    broker?.close();
  });

  app.on('window-all-closed', () => app.quit());
}
