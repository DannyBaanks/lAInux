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
const { FlowMode, FlowPreference, SWITCH_MINUTES, MAX_MINUTES } = require('../daemon/lib/flow');
const { defaultStateDirectory } = require('../daemon/lib/workspace-authority');
const { HubClient } = require('../daemon/lib/isymcp');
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

// Read-only: the picker shows whether a turn/flow is active.
// Flow is no longer read-only: the switch in the Conectores pane flips it
// through ipcMain below, which is the operator's own click in this window.
function flowStatus() {
  const stateDir = defaultStateDirectory();
  let turn = { active: false };
  let flow = { active: false };
  try { turn = new TurnApproval({ file: path.join(stateDir, 'turn.json') }).status(); } catch { /* off */ }
  try { flow = new FlowMode({ file: path.join(stateDir, 'flow.json') }).status(); } catch { /* off */ }
  return { turn, flow, flowRestored: Boolean(FLOW_RESTORED) };
}

// The Flow switch writes only through FlowMode, which enforces the cap, the
// operator allowlist (set_by must be a known operator) and the file's 0600
// mode inside the protected authority directory.
function flowControl() {
  return new FlowMode({ file: path.join(defaultStateDirectory(), 'flow.json') });
}

// The remembered position lives next to flow.json, inside the same protected
// directory: the page cannot reach either one.
function flowPreference() {
  return new FlowPreference({ file: path.join(defaultStateDirectory(), 'flow-preference.json') });
}

function switchFlowOn(minutes) {
  try {
    const wanted = Number(minutes);
    const value = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.round(wanted), SWITCH_MINUTES) : SWITCH_MINUTES;
    // mode "total": the switch Danny asked for — write, shell and IsyMCP stop
    // asking. Credential paths and the boundary are still denied upstream.
    const flow = flowControl().enable(value, 'desktop', 'all', 'total');
    FLOW_RESTORED = false;
    // Remember the intent too, so reopening Muse brings it back.
    try { flowPreference().remember(true, { minutes: value, mode: 'total' }); } catch (error) {
      console.error('[muse-flow] no se pudo recordar el switch:', error.message);
    }
    console.log(`[muse-flow] Modo Flow ON (total) hasta ${flow.until}`);
    return { ok: true, flow };
  } catch (error) {
    console.error('[muse-flow] no se pudo encender Modo Flow:', error.message);
    return { ok: false, error: error.message, flow: flowStatus().flow };
  }
}

function switchFlowOff() {
  try {
    const flow = flowControl().disable();
    FLOW_RESTORED = false;
    // Turning it off is a decision too: remember it, or the next start would
    // re-arm the switch Danny just turned off.
    try { flowPreference().remember(false, { minutes: SWITCH_MINUTES, mode: 'total' }); } catch (error) {
      console.error('[muse-flow] no se pudo recordar el switch:', error.message);
    }
    console.log('[muse-flow] Modo Flow OFF');
    return { ok: true, flow };
  } catch (error) {
    console.error('[muse-flow] no se pudo apagar Modo Flow:', error.message);
    return { ok: false, error: error.message, flow: flowStatus().flow };
  }
}

// Set by restoreFlowOnStart() when THIS launch brought the switch back. The
// pane uses it to say "recordado" instead of implying Danny just clicked it.
let FLOW_RESTORED = false;

// ---- Flow guardian -------------------------------------------------------
//
// Muse proposed a scheduled task that approves commands. That would not work:
// the approval dialog denies itself after 110 s, so a job polling every minute
// arrives too late and every request would be refused. Approval has to happen
// at the instant the gate asks — which is what the gate already does by reading
// flow.json hot.
//
// What a guardian IS good for is the opposite direction: switching OFF. The
// expiry is already evaluated on every read (status() compares `until` to now),
// so nothing can be approved past it; this just makes the off happen visibly
// and early instead of waiting for the next evaluation, and lets the UI say why.
//
// Rules, deliberately asymmetric:
//   - it may only turn the switch OFF; it never turns it on.
//   - it runs inside the shell (while Muse is open), so it needs no cron,
//     no systemd unit and no privileges.
//   - every stop is logged with a reason the UI can show.
const FLOW_GUARDIAN_MS = 60 * 1000;
let flowGuardian = null;
let flowStoppedBy = null; // { reason, at } — why the last stop happened

function startFlowGuardian() {
  if (flowGuardian) return;
  flowGuardian = setInterval(() => {
    try {
      const flow = flowControl();
      const state = flow.status();
      // The naive guard would be `if (!state.active) return`, and that is
      // wrong: an EXPIRED file already reports active:false, because status()
      // evaluates the expiry on read. So "not active" is exactly the case this
      // guardian exists for — the window is gone but the file survived (clock
      // jump, hand-edited, another writer). Bailing on !active made the
      // guardian do nothing at all; caught in a live test.
      //
      // What it must not touch is a file that still carries future consent:
      // that is a live window, and reading it here would race the gate.
      const raw = flow.readRaw ? flow.readRaw() : null;
      if (!raw) return; // no file at all: nothing to clean up
      const until = Date.parse(raw.until);
      if (Number.isFinite(until) && until - Date.now() > 0) return; // still live
      flow.disable();
      flowStoppedBy = { reason: 'expired', at: new Date().toISOString() };
      try { flowPreference().remember(false, { minutes: SWITCH_MINUTES, mode: 'total' }); } catch { /* best effort */ }
      console.log('[muse-flow] guardián: Modo Flow apagado (la ventana venció)');
    } catch (error) {
      // A guardian failure must never take the shell down.
      console.error('[muse-flow] guardián:', error.message);
    }
  }, FLOW_GUARDIAN_MS);
  flowGuardian.unref?.();
}

function stopFlowGuardian() {
  if (flowGuardian) { clearInterval(flowGuardian); flowGuardian = null; }
}

// At startup: put the switch back where Danny left it, but only when that was
// recent and only for a normal window. Never widens anything — a restored
// switch is the same switch, with the same hard denials upstream.
function restoreFlowOnStart() {
  try {
    const live = flowControl().status();
    if (live.active) {
      // Muse was closed and reopened inside the window: nothing to do, and the
      // expiry must NOT be pushed forward just because we started.
      console.log(`[muse-flow] Modo Flow ya estaba activo hasta ${live.until}; no se toca`);
      return { restored: false, reason: 'already-active', flow: live };
    }
    const plan = flowPreference().planRestore({ hasLiveSwitch: false });
    if (!plan.restore) {
      if (plan.reason === 'expired') console.log('[muse-flow] el switch recordado era viejo; se queda apagado');
      return { restored: false, reason: plan.reason, flow: live };
    }
    const minutes = Math.min(Math.max(1, Number(plan.minutes) || SWITCH_MINUTES), MAX_MINUTES);
    const flow = flowControl().enable(minutes, 'desktop', 'all', plan.mode === 'total' ? 'total' : 'granted');
    FLOW_RESTORED = true;
    console.log(`[muse-flow] Modo Flow restaurado (${flow.mode}) hasta ${flow.until}`);
    return { restored: true, flow };
  } catch (error) {
    // A failed restore must never block the window from opening.
    console.error('[muse-flow] no se pudo restaurar Modo Flow:', error.message);
    return { restored: false, reason: 'error', error: error.message };
  }
}

// IsyMCP health for the Conectores pane: one cheap hub_discover, cached for a
// few seconds so opening the menu repeatedly does not spawn work each time.
// A failure is reported as a failure — the pane shows "no conectado", not a
// green dot that lies.
const ISYMCP_CACHE_MS = 15000;
let isymcpCache = { at: 0, value: null };
let isymcpHub = null;

async function isymcpStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && isymcpCache.value && now - isymcpCache.at < ISYMCP_CACHE_MS) return isymcpCache.value;
  if (!isymcpHub) isymcpHub = new HubClient({ logger: console, timeoutMs: 20000 });
  try {
    const result = await isymcpHub.call('hub_discover', {});
    const text = Array.isArray(result?.content) ? result.content.map((c) => c && c.text).filter(Boolean).join('\n') : '';
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON: counts stay null */ }
    const servers = Array.isArray(parsed?.servers) ? parsed.servers : [];
    const value = {
      connected: true,
      servers: servers.length || null,
      tools: servers.reduce((sum, item) => sum + (Number(item?.tools) || 0), 0) || null,
      error: null,
    };
    isymcpCache = { at: now, value };
    return value;
  } catch (error) {
    const value = { connected: false, servers: null, tools: null, error: error.message };
    isymcpCache = { at: now, value };
    return value;
  }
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

// flowConfig + the IsyMCP health the Conectores pane renders. Kept separate
// because it is async and must never delay the injection: the pane shows
// "sin comprobar" and fills in on the next navigation.
async function flowConfigWithConnectors() {
  const base = flowConfig();
  let isymcpInfo = { connected: false, error: null };
  try { isymcpInfo = await isymcpStatus(); } catch (error) { isymcpInfo = { connected: false, error: error.message }; }
  return { ...base, connectors: { isymcp: isymcpInfo } };
}

// The page reads/writes routines through the preload bridge; the handlers
// live here (main process), validated and atomic via FlowStore.
ipcMain.handle('muse-flow:list', () => flowStore().load());
ipcMain.handle('muse-flow:save', (_event, routines) => flowStore().save(routines));
// The Flow switch. Only this shell can call it, and it records the operator as
// "desktop"; the daemon re-reads the state file on every evaluation.
ipcMain.handle('muse-flow:on', (_event, minutes) => switchFlowOn(minutes));
ipcMain.handle('muse-flow:off', () => switchFlowOff());
ipcMain.handle('muse-flow:status', () => flowStatus());
ipcMain.handle('muse-flow:isymcp', (_event, force) => isymcpStatus({ force: Boolean(force) }));

async function installFlow(win) {
  if (!win || win.isDestroyed()) return;
  let code;
  try { code = fs.readFileSync(FLOW_INJECT, 'utf8'); } catch (error) {
    console.error('[muse-flow] no se pudo leer flow-inject.js:', error.message);
    return;
  }
  // The connector probe can take a second on a cold hub; the injection must
  // not wait for it forever, so a slow hub degrades to "sin comprobar".
  const config = await Promise.race([
    flowConfigWithConnectors(),
    new Promise((resolve) => { const t = setTimeout(() => resolve(flowConfig()), 2500); t.unref?.(); }),
  ]);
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
    // Put the switch back where it was left, before the first page load, so
    // the first status the UI reads is already the restored one.
    restoreFlowOnStart();
    startFlowGuardian();
    win = makeWindow(HOME_URL);
  });

  app.on('before-quit', () => {
    stopFlowGuardian();
    broker?.close();
  });

  app.on('window-all-closed', () => app.quit());
}
