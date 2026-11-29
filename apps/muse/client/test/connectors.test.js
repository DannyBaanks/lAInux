'use strict';

// The Conectores pane: IsyMCP as a real connector and the Modo Flow switch.
//
// Driven against the same fake DOM the rest of the client suite uses, with a
// stub broker standing in for the preload. What is asserted is the contract
// that matters:
//   - the pane reports what the daemon said, never a prettier version;
//   - the switch is a real role="switch" with aria-checked, driven by the
//     daemon's answer and re-rendered from it;
//   - a failing broker leaves the switch OFF and says so;
//   - the connector never claims a hub is up when the probe failed.
const test = require('node:test');
const assert = require('node:assert/strict');

const flow = require('../flow-inject');
const { FakeEvent, FakeMutationObserver, makeDocument, makeEl } = require('./fake-dom');

function installGlobals(doc) {
  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.MutationObserver = FakeMutationObserver;
  globalThis.Event = FakeEvent;
  globalThis.KeyboardEvent = FakeEvent;
  globalThis.HTMLTextAreaElement = { prototype: {} };
  globalThis.HTMLElement = { prototype: {} };
  globalThis.innerWidth = 1280;
  globalThis.innerHeight = 860;
  globalThis.addEventListener = () => {};
  delete globalThis.__museFlowInstalled;
  delete globalThis.__museFlow;
}

// Same composer anatomy the page has: a box with a textarea, the page's own
// "+" in a left row, and the mic/send buttons in a right row.
function makeComposerDoc() {
  const doc = makeDocument();
  const box = makeEl('div', { class: 'composer-box' });
  const wrap = makeEl('div', { class: 'textarea-wrap' });
  const textarea = makeEl('textarea', { placeholder: 'Mensaje' });
  const fileInput = makeEl('input', { type: 'file', class: 'sr-only', multiple: '' });
  fileInput.files = [];
  wrap.appendChild(textarea);
  wrap.appendChild(fileInput);
  const leftRow = makeEl('div', { class: 'left-row' });
  const attach = makeEl('button', { 'aria-label': 'Adjuntar archivo' });
  leftRow.appendChild(attach);
  const rightRow = makeEl('div', { class: 'right-row' });
  rightRow.appendChild(makeEl('button', { 'aria-label': 'Micrófono', type: 'button' }));
  rightRow.appendChild(makeEl('button', { 'aria-label': 'Enviar', type: 'button' }));
  box.appendChild(wrap);
  box.appendChild(leftRow);
  box.appendChild(rightRow);
  doc.body.appendChild(box);
  return { doc };
}

function boot(doc, config) {
  installGlobals(doc);
  globalThis.__MUSE_FLOW_CONFIG__ = config;
  return flow.installFlowUI(config);
}

// Opens the pill menu and then the Conectores sub-pane. The fake DOM's
// textContent is a plain property (it does not aggregate children), so the
// entry is found by position: attach source, clip, paste, [sep], Conectores,
// Rutinas. The existing suite locates items the same way.
function openConnectors(handle, doc) {
  handle.openMenu();
  const main = doc.body.querySelector('.muse-menu');
  const items = main.querySelectorAll('.muse-menu-item');
  const entry = items.find((i) => {
    const titles = i.querySelectorAll('.ti');
    return titles.length && /Conectores/.test(titles[0].textContent || '');
  }) || items[items.length - 2];
  assert.ok(entry, 'the Conectores entry must exist');
  entry.click();
  const sub = doc.body.querySelector('.muse-menu.is-sub');
  assert.ok(sub, 'the connectors pane must open');
  return sub;
}

// The fake DOM's textContent is a plain property, so a pane's text is the
// concatenation of its own leaf nodes. This helper reads them in order.
function paneText(root) {
  const out = [];
  const walk = (node) => {
    if (!node.children || node.children.length === 0) {
      if (node.textContent) out.push(node.textContent);
      return;
    }
    for (const child of node.children) walk(child);
  };
  walk(root);
  return out.join(' ');
}

const baseBroker = () => ({ list: () => ({ routines: [], source: 'profile' }) });

// ---- the connector row -----------------------------------------------------
test('Conectores: IsyMCP shows the counts the daemon reported', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, {
      customs: [], status: {},
      connectors: { isymcp: { connected: true, servers: 19, tools: 240, error: null } },
      broker: baseBroker(),
    });
    const sub = openConnectors(handle, doc);
    const desc = sub.querySelectorAll('.de').map((n) => n.textContent).join(' | ');
    assert.match(desc, /19 MCP/);
    assert.match(desc, /240 tools/);
    assert.ok(sub.querySelector('.muse-dot'), 'a live dot is rendered');
    assert.ok(!sub.querySelector('.muse-dot.off'), 'and it is not the hollow one');
    const st = handle.status();
    assert.equal(st.connectors.isymcp.connected, true);
    assert.equal(st.connectors.isymcp.servers, 19);
  } finally { delete globalThis.__museFlowInstalled; }
});

test('Conectores: a failed hub probe reads "no conectado", never a live dot', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, {
      customs: [], status: {},
      connectors: { isymcp: { connected: false, servers: null, tools: null, error: 'no such binary' } },
      broker: baseBroker(),
    });
    const sub = openConnectors(handle, doc);
    assert.match(paneText(sub), /no conectado/);
    // A hub that is down shows the error dot (red), never the live white one;
    // a hub merely unprobed shows the hollow one.
    assert.ok(sub.querySelector('.muse-dot.err'), 'the dot must not look live when the hub is down');
    assert.match(paneText(sub), /no such binary/, 'the real error is shown, not swallowed');
    assert.equal(handle.status().connectors.isymcp.connected, false);
  } finally { delete globalThis.__museFlowInstalled; }
});

test('Conectores: a missing probe is "sin comprobar", not a fake success', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, { customs: [], status: {}, broker: baseBroker() });
    const sub = openConnectors(handle, doc);
    assert.match(paneText(sub), /sin comprobar/);
    assert.equal(handle.status().connectors.isymcp.connected, false);
  } finally { delete globalThis.__museFlowInstalled; }
});

// ---- the switch ------------------------------------------------------------
test('Modo Flow: it is a real role=switch with the iOS knob', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, {
      customs: [], status: { flow: { active: true, mode: 'total', remainingMs: 60000 } },
      connectors: { isymcp: { connected: true, servers: 3, tools: 9 } },
      broker: baseBroker(),
    });
    const sub = openConnectors(handle, doc);
    const sw = sub.querySelector('.muse-switch');
    assert.ok(sw, 'the switch is rendered');
    assert.equal(sw.getAttribute('role'), 'switch');
    assert.equal(sw.getAttribute('aria-checked'), 'true');
    assert.ok(sw.querySelector('.knob'), 'the knob exists');
    assert.equal(handle.status().flowSwitch.active, true);
    assert.equal(handle.status().flowSwitch.mode, 'total');
  } finally { delete globalThis.__museFlowInstalled; }
});

test('Modo Flow: off by default, and the description says what it does', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, {
      customs: [], status: { flow: { active: false } },
      connectors: { isymcp: { connected: true } },
      broker: baseBroker(),
    });
    const sub = openConnectors(handle, doc);
    assert.equal(sub.querySelector('.muse-switch').getAttribute('aria-checked'), 'false');
    assert.match(paneText(sub), /te pide permiso en cada acción/);
    // The honest footer: what stays denied and when it turns itself off.
    assert.match(paneText(sub), /\.ssh/);
    assert.match(paneText(sub), /2 h/);
  } finally { delete globalThis.__museFlowInstalled; }
});

test('Modo Flow: turning it on asks the daemon for the 2 h window and adopts its answer', async () => {
  const { doc } = makeComposerDoc();
  let calledWith = null;
  try {
    const handle = boot(doc, {
      customs: [], status: { flow: { active: false } },
      connectors: { isymcp: { connected: true } },
      broker: {
        ...baseBroker(),
        flowOn: (minutes) => { calledWith = minutes; return { ok: true, flow: { active: true, mode: 'total', remainingMs: 7200000 } }; },
        flowOff: () => ({ ok: true, flow: { active: false } }),
      },
    });
    let sub = openConnectors(handle, doc);
    sub.querySelector('.muse-switch').click();
    await new Promise((r) => setImmediate(r));
    assert.equal(calledWith, 120, 'the switch asks for a 2 h window');
    sub = doc.body.querySelector('.muse-menu.is-sub');
    assert.equal(sub.querySelector('.muse-switch').getAttribute('aria-checked'), 'true');
    assert.equal(handle.status().flowSwitch.active, true);
    assert.equal(handle.status().flowSwitch.mode, 'total');
  } finally { delete globalThis.__museFlowInstalled; }
});

test('Modo Flow: turning it off when active calls flowOff', async () => {
  const { doc } = makeComposerDoc();
  let offCalls = 0;
  try {
    const handle = boot(doc, {
      customs: [], status: { flow: { active: true, mode: 'total', remainingMs: 30000 } },
      connectors: { isymcp: { connected: true } },
      broker: {
        ...baseBroker(),
        flowOn: () => ({ ok: true, flow: { active: true, mode: 'total' } }),
        flowOff: () => { offCalls += 1; return { ok: true, flow: { active: false } }; },
      },
    });
    const sub = openConnectors(handle, doc);
    sub.querySelector('.muse-switch').click();
    await new Promise((r) => setImmediate(r));
    assert.equal(offCalls, 1);
    const after = doc.body.querySelector('.muse-menu.is-sub');
    assert.equal(after.querySelector('.muse-switch').getAttribute('aria-checked'), 'false');
    assert.equal(handle.status().flowSwitch.active, false);
  } finally { delete globalThis.__museFlowInstalled; }
});

test('Modo Flow: a failing broker leaves the switch OFF and reports the failure', async () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, {
      customs: [], status: { flow: { active: false } },
      connectors: { isymcp: { connected: true } },
      broker: {
        ...baseBroker(),
        flowOn: () => { throw new Error('daemon caído'); },
        flowOff: () => ({ ok: true, flow: { active: false } }),
      },
    });
    openConnectors(handle, doc).querySelector('.muse-switch').click();
    await new Promise((r) => setImmediate(r));
    const sub = doc.body.querySelector('.muse-menu.is-sub');
    assert.equal(sub.querySelector('.muse-switch').getAttribute('aria-checked'), 'false', 'the switch must not lie');
    const chip = doc.body.querySelector('.muse-flow-chip');
    assert.ok(chip, 'the failure is visible in the UI');
    // showChip paints the message through innerHTML on a .tx node (our own
    // strings only), so that is where the text lives.
    const chipText = chip.querySelector('.tx') ? chip.querySelector('.tx').innerHTML : '';
    assert.match(chipText, /Modo Flow/);
    assert.match(chipText, /daemon caído/);
    assert.equal(handle.status().flowSwitch.active, false);
  } finally { delete globalThis.__museFlowInstalled; }
});

test('Modo Flow: with no broker at all the switch refuses instead of pretending', async () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, {
      customs: [], status: { flow: { active: false } },
      connectors: { isymcp: { connected: true } },
    });
    openConnectors(handle, doc).querySelector('.muse-switch').click();
    await new Promise((r) => setImmediate(r));
    assert.equal(handle.status().flowSwitch.active, false);
    assert.match(doc.body.querySelector('.muse-flow-chip').querySelector('.tx').innerHTML, /shell no expone/);
  } finally { delete globalThis.__museFlowInstalled; }
});

test('Conectores: Gmail/Drive/GitHub are named as unavailable, not faked', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, {
      customs: [], status: { flow: { active: false } },
      connectors: { isymcp: { connected: true } },
      broker: baseBroker(),
    });
    const sub = openConnectors(handle, doc);
    assert.match(paneText(sub), /Gmail, Drive y GitHub no están aquí/);
    assert.ok(!paneText(sub).includes('Próximamente'), 'the old placeholder is gone');
  } finally { delete globalThis.__museFlowInstalled; }
});
