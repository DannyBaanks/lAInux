'use strict';

// Regression: opening a SUB-PANE closed it in the same click.
//
// The bug, reported live ("solo pasa con Flow y Conectores"):
//   1. click on "Conectores" → makeItem's handler calls renderPane('connectors')
//   2. renderPane REMOVES the old pane and mounts the new one in its place
//   3. the same click keeps BUBBLING up to the document listener that closes
//      the menu on outside clicks
//   4. that listener asks `paneNode.contains(e.target)` — but e.target is the
//      button inside the pane that was just unmounted, so contains() is false
//   5. closePane() runs: the sub-pane vanishes the instant it appears
//
// Only Rutinas Flow and Conectores were affected because they are the only
// items with `chev` (a sub-pane). Every other item closes the menu on purpose,
// so nothing looked wrong there.
//
// These tests bubble the click through ancestors to the document, which is what
// the browser does. The shared fake DOM's click() does not bubble, which is
// exactly why the original suite never caught this.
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

function makeComposerDoc() {
  const doc = makeDocument();
  const box = makeEl('div', { class: 'composer-box' });
  const wrap = makeEl('div', { class: 'textarea-wrap' });
  wrap.appendChild(makeEl('textarea', { placeholder: 'Mensaje' }));
  const leftRow = makeEl('div', { class: 'left-row' });
  leftRow.appendChild(makeEl('button', { 'aria-label': 'Adjuntar archivo' }));
  box.appendChild(wrap);
  box.appendChild(leftRow);
  doc.body.appendChild(box);
  return { doc };
}

// A REAL click: dispatched on the element AND bubbled to every ancestor and
// then the document, in that order — the way a browser delivers it.
function realClick(target, doc) {
  const ev = new FakeEvent('click', { bubbles: true, cancelable: true });
  ev.target = target;
  const path = [];
  let node = target;
  while (node) { path.push(node); node = node.parentElement; }
  for (const el of path) {
    // Each node's own listeners see the event (the menu item's handler runs
    // while the event is at that node, BEFORE it reaches the document).
    for (const fn of (el._listeners && el._listeners.click) || []) fn(ev);
  }
  for (const fn of (doc._listeners && doc._listeners.click) || []) fn(ev);
  return ev;
}

function boot(doc, config) {
  installGlobals(doc);
  globalThis.__MUSE_FLOW_CONFIG__ = config;
  return flow.installFlowUI(config);
}

const baseConfig = () => ({
  customs: [],
  status: { flow: { active: false } },
  connectors: { isymcp: { connected: true, servers: 4, tools: 20 } },
  broker: { list: () => ({ routines: [], source: 'profile' }) },
});

function menuItemByTitle(doc, title) {
  const menu = doc.body.querySelector('.muse-menu');
  assert.ok(menu, 'the main menu must be open');
  const items = menu.querySelectorAll('.muse-menu-item');
  const found = items.find((i) => {
    const t = i.querySelectorAll('.ti');
    return t.length && (t[0].textContent || '').indexOf(title) >= 0;
  });
  assert.ok(found, `menu item "${title}" must exist`);
  return found;
}

test('regression: a bubbled click on "Conectores" leaves the sub-pane OPEN', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, baseConfig());
    handle.openMenu();
    realClick(menuItemByTitle(doc, 'Conectores'), doc);
    const sub = doc.body.querySelector('.muse-menu.is-sub');
    assert.ok(sub, 'the connectors pane must survive the click that opened it');
    assert.equal(handle.status().pane, 'connectors');
  } finally { delete globalThis.__museFlowInstalled; }
});

test('regression: a bubbled click on "Rutinas Flow" leaves the sub-pane OPEN', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, { ...baseConfig(), customs: [{ id: 'x', title: 'X', prompt: 'p' }] });
    handle.openMenu();
    realClick(menuItemByTitle(doc, 'Rutinas Flow'), doc);
    const sub = doc.body.querySelector('.muse-menu.is-sub');
    assert.ok(sub, 'the routines pane must survive the click that opened it');
    assert.equal(handle.status().pane, 'routines');
  } finally { delete globalThis.__museFlowInstalled; }
});

test('regression: the switch in the Connectors pane is not dismissed by its own click', async () => {
  const { doc } = makeComposerDoc();
  let calls = 0;
  try {
    const handle = boot(doc, {
      ...baseConfig(),
      broker: {
        list: () => ({ routines: [], source: 'profile' }),
        flowOn: () => { calls += 1; return { ok: true, flow: { active: true, mode: 'total', remainingMs: 7200000 } }; },
        flowOff: () => ({ ok: true, flow: { active: false } }),
      },
    });
    handle.openMenu();
    realClick(menuItemByTitle(doc, 'Conectores'), doc);
    const sw = doc.body.querySelector('.muse-menu.is-sub').querySelector('.muse-switch');
    assert.ok(sw);
    realClick(sw, doc);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1, 'the switch must reach the broker');
    // The pane is still there after the switch re-renders itself.
    assert.ok(doc.body.querySelector('.muse-menu.is-sub'), 'the pane stays open after toggling');
    assert.equal(doc.body.querySelector('.muse-menu.is-sub').querySelector('.muse-switch').getAttribute('aria-checked'), 'true');
  } finally { delete globalThis.__museFlowInstalled; }
});

test('regression: the "back" arrow returns to the main menu and keeps it open', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, baseConfig());
    handle.openMenu();
    realClick(menuItemByTitle(doc, 'Conectores'), doc);
    const back = doc.body.querySelector('.muse-menu.is-sub').querySelector('.back');
    assert.ok(back, 'the sub-pane has a back arrow');
    realClick(back, doc);
    // The fake DOM's selector engine has no :not(); going back must leave
    // exactly one pane in the DOM and it must be the main one.
    const menus = doc.body.querySelectorAll('.muse-menu');
    assert.equal(menus.length, 1, 'going back must show the main menu again, not close everything');
    assert.ok(!menus[0].classList.contains('is-sub'), 'and it must be the main menu');
    assert.equal(handle.status().pane, 'main');
  } finally { delete globalThis.__museFlowInstalled; }
});

test('a genuine outside click still closes the menu', () => {
  const { doc } = makeComposerDoc();
  try {
    const handle = boot(doc, baseConfig());
    handle.openMenu();
    realClick(menuItemByTitle(doc, 'Conectores'), doc);
    assert.ok(doc.body.querySelector('.muse-menu.is-sub'));
    const outside = makeEl('div', { class: 'somewhere-else' });
    doc.body.appendChild(outside);
    realClick(outside, doc);
    assert.equal(doc.body.querySelector('.muse-menu.is-sub'), null, 'an outside click must still close it');
    assert.equal(handle.status().pane, null);
  } finally { delete globalThis.__museFlowInstalled; }
});
