'use strict';

// Tests for the Flow picker (flow-inject.js): pure helpers + the full
// install/attach/open/run/finish/undo cycle against a minimal fake DOM
// (no jsdom: the client has no dependencies).
const test = require('node:test');
const assert = require('node:assert/strict');
const flow = require('../flow-inject');
const flowsJson = require('../flows.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- minimal fake DOM ----------
class FakeEvent {
  constructor(type, opts = {}) {
    this.type = type;
    this.key = opts.key;
    this.bubbles = !!opts.bubbles;
    this.cancelable = !!opts.cancelable;
    this.defaultPrevented = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() {}
}

function matches(el, sel) {
  sel = sel.trim();
  if (!sel) return false;
  const tagMatch = sel.match(/^([a-zA-Z][a-zA-Z0-9]*)/);
  let rest = sel;
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    rest = sel.slice(tagMatch[1].length);
  }
  for (const c of rest.match(/\.[a-zA-Z0-9_-]+/g) || []) {
    if (!el.classList.contains(c.slice(1))) return false;
  }
  for (const a of rest.match(/\[[^\]]+\]/g) || []) {
    const m = a.match(/^\[([a-zA-Z0-9_-]+)(="([^"]*)")?\]$/);
    if (!m) return false;
    const val = el.getAttribute(m[1]);
    if (m[3] !== undefined) { if (val !== m[3]) return false; }
    else if (val === null) return false;
  }
  return true;
}

function queryAllFrom(root, selector) {
  const out = [];
  const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
  const walk = (node) => {
    for (const child of node.children || []) {
      if (parts.some((p) => matches(child, p))) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function makeEl(tag, attrs = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    parentElement: null,
    attributes: { ...attrs },
    style: { _props: {}, setProperty(k, v, pri) { this[k] = v; this._props[k] = { v, pri }; }, getPropertyValue(k) { return this[k] || ''; } },
    className: attrs.class || '',
    textContent: '',
    _innerHTML: '',
    value: '',
    type: attrs.type || '',
    title: attrs.title || '',
    disabled: false,
    isContentEditable: false,
    offsetParent: {},
    _listeners: {},
    _connected: false,
    getAttribute(name) { return this.attributes[name] ?? null; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      setConnected(child, this._connected);
      return child;
    },
    insertBefore(child, ref) {
      const i = ref ? this.children.indexOf(ref) : -1;
      child.parentElement = this;
      if (i < 0) this.children.push(child);
      else this.children.splice(i, 0, child);
      setConnected(child, this._connected);
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentElement = null;
      setConnected(child, false);
      return child;
    },
    contains(node) {
      let n = node;
      while (n) { if (n === this) return true; n = n.parentElement; }
      return false;
    },
    querySelectorAll(sel) { return queryAllFrom(this, sel); },
    querySelector(sel) { return queryAllFrom(this, sel)[0] || null; },
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); },
    dispatchEvent(ev) {
      for (const fn of this._listeners[ev.type] || []) fn(ev);
      return true;
    },
    click() { this.dispatchEvent(new FakeEvent('click')); },
    focus() { focusedEl = this; },
    getBoundingClientRect() { return { left: 100, top: 800, bottom: 832, width: 60, height: 32 }; },
    getClientRects() { return [{ width: 10, height: 10 }]; },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._innerHTML; },
    set(v) { this._innerHTML = String(v); },
  });
  Object.defineProperty(el, 'isConnected', { get() { return this._connected; } });
  Object.defineProperty(el, 'nextSibling', {
    get() {
      if (!this.parentElement) return null;
      const sibs = this.parentElement.children;
      const i = sibs.indexOf(this);
      return sibs[i + 1] || null;
    },
  });
  el.classList = {
    add: (c) => { const s = new Set(el.className.split(/\s+/).filter(Boolean)); s.add(c); el.className = [...s].join(' '); },
    remove: (c) => { const s = new Set(el.className.split(/\s+/).filter(Boolean)); s.delete(c); el.className = [...s].join(' '); },
    contains: (c) => el.className.split(/\s+/).includes(c),
  };
  return el;
}

function setConnected(node, value) {
  node._connected = value;
  for (const child of node.children || []) setConnected(child, value);
}

let focusedEl = null;
let lastObserver = null;
class FakeMutationObserver {
  constructor(cb) { this.cb = cb; lastObserver = this; }
  observe() {}
  disconnect() {}
}

function makeDocument() {
  const html = makeEl('html');
  const head = makeEl('head');
  const body = makeEl('body');
  html.appendChild(head);
  html.appendChild(body);
  setConnected(html, true);
  const doc = {
    documentElement: html,
    head,
    body,
    _listeners: {},
    createElement: (tag) => makeEl(tag),
    querySelectorAll: (sel) => queryAllFrom(html, sel),
    querySelector: (sel) => queryAllFrom(html, sel)[0] || null,
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); },
    dispatchEvent(ev) { for (const fn of this._listeners[ev.type] || []) fn(ev); return true; },
  };
  return doc;
}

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
  lastObserver = null;
  focusedEl = null;
}

function cleanupGlobals() {
  delete globalThis.document;
  delete globalThis.window;
  delete globalThis.MutationObserver;
  delete globalThis.Event;
  delete globalThis.KeyboardEvent;
  delete globalThis.HTMLTextAreaElement;
  delete globalThis.HTMLElement;
  delete globalThis.innerWidth;
  delete globalThis.innerHeight;
  delete globalThis.addEventListener;
  delete globalThis.__museFlowInstalled;
  delete globalThis.__museFlow;
}

// A composer like the real one: textarea + a button row with mic + send.
function makeComposerDoc() {
  const doc = makeDocument();
  const box = makeEl('div', { class: 'composer-box' });
  const textarea = makeEl('textarea', { placeholder: 'Escribe un mensaje' });
  const row = makeEl('div', { class: 'composer-row' });
  const mic = makeEl('button', { 'aria-label': 'Micrófono', type: 'button' });
  mic.textContent = 'Mic';
  const send = makeEl('button', { 'aria-label': 'Enviar', type: 'button' });
  send.textContent = 'Enviar';
  row.appendChild(mic);
  row.appendChild(send);
  box.appendChild(textarea);
  box.appendChild(row);
  doc.body.appendChild(box);
  return { doc, box, textarea, row, mic, send };
}

const ROUTINES = [
  { id: 'revisar-ci', monogram: 'CI', title: 'Revisar CI', description: 'CI', prompt: 'Revisa el CI por favor.' },
  { id: 'resumir-gmail', monogram: 'GM', title: 'Resumir Gmail', description: 'Gmail', prompt: 'Resume Gmail por favor.', needsTurn: true },
];

// ---------- pure helpers ----------
test('flows.json: las rutinas built-in son válidas y únicas', () => {
  const v = flow.validateFlows(flowsJson);
  assert.deepEqual(v, { ok: true, errors: [] });
  assert.ok(flowsJson.routines.length >= 3);
  for (const r of flowsJson.routines) {
    assert.equal(typeof r.id, 'string');
    assert.equal(typeof r.title, 'string');
    assert.equal(typeof r.prompt, 'string');
  }
});

test('validateFlows rechaza prompt ausente e ids duplicados', () => {
  assert.equal(flow.validateFlows({ routines: [{ id: 'a', title: 'A' }] }).ok, false);
  assert.equal(flow.validateFlows({ routines: [
    { id: 'a', title: 'A', prompt: 'x' },
    { id: 'a', title: 'B', prompt: 'y' },
  ] }).ok, false);
  assert.equal(flow.validateFlows({ routines: 'no' }).ok, false);
});

test('mergeRoutines: la personalizada reemplaza por id y la nueva se añade', () => {
  const merged = flow.mergeRoutines(ROUTINES, [
    { id: 'revisar-ci', title: 'CI propio', prompt: 'otro' },
    { id: 'nueva', title: 'Nueva', prompt: 'n' },
  ]);
  assert.deepEqual(merged.map((r) => r.id), ['revisar-ci', 'resumir-gmail', 'nueva']);
  assert.equal(merged[0].title, 'CI propio');
});

test('buildRoutinePrompt añade la línea del turno solo cuando needsTurn', () => {
  assert.ok(!flow.buildRoutinePrompt(ROUTINES[0]).includes('Aprobar todo este turno'));
  assert.ok(flow.buildRoutinePrompt(ROUTINES[1]).includes('Aprobar todo este turno'));
});

test('formatRemaining y undoRequestText', () => {
  assert.equal(flow.formatRemaining(600000), '10:00');
  assert.equal(flow.formatRemaining(65000), '1:05');
  assert.equal(flow.formatRemaining(0), '0:00');
  assert.ok(flow.undoRequestText('Revisar CI').includes('Revisar CI'));
  assert.ok(flow.undoRequestText('Revisar CI').includes('muse-node undo'));
});

// ---------- DOM helpers ----------
test('findComposer / mic / send / stop sobre el DOM falso', () => {
  const { doc, textarea, mic, send } = makeComposerDoc();
  assert.equal(flow.findComposer(doc), textarea);
  const row = flow.closestButtonRow(textarea);
  assert.ok(row);
  assert.equal(flow.findMicButton(row), mic);
  assert.equal(flow.findSendButton(row), send);
  assert.equal(flow.findStopButton(doc), null);
  const stop = makeEl('button', { 'aria-label': 'Detener' });
  doc.body.appendChild(stop);
  assert.equal(flow.findStopButton(doc), stop);
});

test('setComposerText escribe y dispara input; submitComposer pulsa Enviar', () => {
  const { doc, textarea, send } = makeComposerDoc();
  let inputs = 0;
  let sent = false;
  textarea.addEventListener('input', () => { inputs += 1; });
  send.addEventListener('click', () => { sent = true; });
  const win = { Event: FakeEvent, KeyboardEvent: FakeEvent, HTMLTextAreaElement: { prototype: {} }, HTMLElement: { prototype: {} } };
  assert.equal(flow.setComposerText(textarea, 'hola flow', win), true);
  assert.equal(textarea.value, 'hola flow');
  assert.equal(inputs, 1);
  assert.deepEqual(flow.submitComposer(textarea, doc, win), { ok: true, via: 'send-button' });
  assert.equal(sent, true);
});

// ---------- ciclo completo ----------
test('install: botón junto al micrófono, picker, correr, terminar, deshacer', async () => {
  const { doc, textarea, row, mic, send } = makeComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    let sent = 0;
    let stopBtn = null;
    send.addEventListener('click', () => {
      sent += 1;
      if (!stopBtn) {
        stopBtn = makeEl('button', { 'aria-label': 'Detener' });
        stopBtn.textContent = 'Detener';
        doc.body.appendChild(stopBtn);
      }
    });
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: [], status: { turn: { active: false }, flow: { active: false } } });
    assert.ok(handle);
    assert.deepEqual(handle.status(), { installed: true, attached: true, composerFound: true, running: null, routines: ['revisar-ci', 'resumir-gmail'], attachButton: false, pageAttachHidden: false });
    // El botón quedó entre el micrófono y Enviar.
    assert.equal(row.children[1].className, 'muse-flow-btn');
    assert.equal(row.children[0], mic);
    assert.equal(row.children[2], send);
    // Abrir el picker y correr la primera rutina con un clic.
    handle.open();
    const picker = doc.body.querySelector('.muse-flow-picker');
    assert.ok(picker);
    const items = picker.querySelectorAll('.muse-flow-item');
    assert.equal(items.length, 2);
    assert.equal(items[0].querySelector('.muse-flow-mono').textContent, 'CI');
    items[0].click();
    assert.equal(textarea.value, 'Revisa el CI por favor.');
    assert.equal(sent, 1);
    assert.equal(handle.status().running, 'revisar-ci');
    const chip = doc.body.querySelector('.muse-flow-chip');
    assert.ok(chip);
    assert.ok(chip.querySelector('.tx').innerHTML.includes('Flow corriendo'));
    // Streaming: aparece Detener y luego desaparece -> Flow terminado.
    await sleep(900);
    assert.ok(stopBtn);
    doc.body.removeChild(stopBtn);
    stopBtn = null;
    await sleep(900);
    assert.equal(handle.status().running, null);
    const chip2 = doc.body.querySelector('.muse-flow-chip');
    assert.ok(chip2.querySelector('.tx').innerHTML.includes('Flow terminado'));
    // Deshacer: escribe la petición y la envía.
    const undoBtn = chip2.querySelectorAll('button').find((b) => b.textContent === 'Deshacer');
    assert.ok(undoBtn);
    undoBtn.click();
    assert.ok(textarea.value.includes('Deshaz los cambios del último flow (Revisar CI)'));
    assert.equal(sent, 2);
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('install sin compositor: instalado pero no adjunto, y no rompe nada', () => {
  const doc = makeDocument();
  installGlobals(doc);
  try {
    const handle = flow.installFlowUI({ builtIns: ROUTINES, customs: [], status: {} });
    assert.ok(handle);
    assert.equal(handle.status().attached, false);
    assert.equal(handle.status().composerFound, false);
    // Segunda instalación devuelve el mismo handle (guardia anti-doble).
    assert.equal(flow.installFlowUI({ builtIns: ROUTINES, customs: [], status: {} }), handle);
  } finally {
    cleanupGlobals();
  }
});

test('findStopButton ignora el botón Parar del propio chip Flow', () => {
  const { doc } = makeComposerDoc();
  const chip = makeEl('div', { class: 'muse-flow-chip' });
  const parar = makeEl('button', {});
  parar.textContent = 'Parar';
  chip.appendChild(parar);
  doc.body.appendChild(chip);
  assert.equal(flow.isFlowOwned(parar), true);
  assert.equal(flow.findStopButton(doc), null);
  const real = makeEl('button', { 'aria-label': 'Detener' });
  doc.body.appendChild(real);
  assert.equal(flow.findStopButton(doc), real);
});

// ---------- attach menu: el "+" de la página se reemplaza por una lista ----------
// Un compositor como el real de muse.ai: textarea + input[type=file].sr-only +
// fila izquierda [botón "Adjuntar archivo"] + fila derecha [mic][enviar].
function makeAttachComposerDoc() {
  const doc = makeDocument();
  const box = makeEl('div', { class: 'composer-box' });
  const textareaWrap = makeEl('div', { class: 'textarea-wrap' });
  const textarea = makeEl('textarea', { placeholder: 'Mensaje' });
  const fileInput = makeEl('input', { type: 'file', class: 'sr-only', multiple: '' });
  fileInput.files = [];
  textareaWrap.appendChild(textarea);
  textareaWrap.appendChild(fileInput);
  const leftRow = makeEl('div', { class: 'left-row' });
  const attach = makeEl('button', { 'aria-label': 'Adjuntar archivo' });
  leftRow.appendChild(attach);
  const rightRow = makeEl('div', { class: 'right-row' });
  const mic = makeEl('button', { 'aria-label': 'Micrófono', type: 'button' });
  const send = makeEl('button', { 'aria-label': 'Enviar', type: 'button' });
  rightRow.appendChild(mic);
  rightRow.appendChild(send);
  box.appendChild(textareaWrap);
  box.appendChild(leftRow);
  box.appendChild(rightRow);
  doc.body.appendChild(box);
  return { doc, box, textarea, fileInput, leftRow, rightRow, attach, mic, send };
}

test('findAttachButton / findFileInput localizan el "+" y el input oculto de la página', () => {
  const { doc, textarea, attach, fileInput } = makeAttachComposerDoc();
  assert.equal(flow.findAttachButton(doc, textarea), attach);
  assert.equal(flow.findFileInput(doc), fileInput);
  // Otro idioma (inglés) también cuenta.
  attach.setAttribute('aria-label', 'Attach file');
  assert.equal(flow.findAttachButton(doc, textarea), attach);
  // Sin aria-label no se toca nada (nunca adivinar por la forma del svg).
  attach.setAttribute('aria-label', '');
  assert.equal(flow.findAttachButton(doc, textarea), null);
});

test('injectFiles entrega los archivos al input de la página y dispara change', () => {
  const { fileInput } = makeAttachComposerDoc();
  const fakeFile = { name: 'a.txt' };
  let changes = 0;
  fileInput.addEventListener('change', () => { changes += 1; });
  // Fake win sin DataTransfer: cae en la asignación directa.
  const win = { Event: FakeEvent };
  assert.equal(flow.injectFiles(fileInput, [fakeFile], win), true);
  assert.equal(fileInput.files.length, 1);
  assert.equal(fileInput.files[0], fakeFile);
  assert.equal(changes, 1);
  // Lista vacía o input nulo: no hace nada.
  assert.equal(flow.injectFiles(fileInput, [], win), false);
  assert.equal(flow.injectFiles(null, [fakeFile], win), false);
});

test('install con "+" en la página: lo oculta sin removerlo, pone el pill propio y Flow a su izquierda', () => {
  const { doc, leftRow, attach } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: [], status: {} });
    const st = handle.status();
    assert.equal(st.attachButton, true);
    assert.equal(st.pageAttachHidden, true);
    assert.equal(st.attached, true);
    // El "+" original sigue en el DOM (React lo necesita), oculto.
    assert.ok(attach.parentElement, 'el botón original no debe removerse');
    assert.equal(attach.style.getPropertyValue('display'), 'none');
    assert.equal(attach.getAttribute('data-muse-flow-hidden'), '1');
    assert.equal(attach.getAttribute('aria-hidden'), 'true');
    // Nuestro pill está justo después del original, dentro de la misma fila.
    const pill = leftRow.querySelector('.muse-attach-btn');
    assert.ok(pill);
    assert.equal(pill.getAttribute('aria-haspopup'), 'menu');
    assert.equal(pill.getAttribute('aria-expanded'), 'false');
    assert.equal(pill.parentElement, leftRow);
    // Flow quedó a la IZQUIERDA del pill (orden visual [Flow] [+]), no entre el + y el texto.
    // El original oculto puede quedar antes o después de Flow; lo que importa es el orden visible.
    const flowBtn = leftRow.querySelector('.muse-flow-btn');
    assert.ok(flowBtn);
    const visibleOrder = leftRow.children.filter((c) => c !== attach).map((c) => c.className.split(' ')[0]);
    assert.deepEqual(visibleOrder, ['muse-flow-btn', 'muse-attach-btn']);
    assert.equal(flowBtn.nextSibling, pill);
    // Flow lleva margen para no quedar pegado al pill.
    assert.ok(doc.head.querySelector('style').textContent.includes('.muse-flow-btn{margin-right:6px}'));
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('menú attach: abre con la lista, cierra con Esc/click fuera, y "Añadir archivo" pulsa el input de la página', () => {
  const { doc, fileInput } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    let inputClicks = 0;
    fileInput.addEventListener('click', () => { inputClicks += 1; });
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: [], status: {} });
    const pill = doc.body.querySelector('.muse-attach-btn');
    // Clic en el pill abre el menú.
    pill.click();
    const menu = doc.body.querySelector('.muse-attach-menu');
    assert.ok(menu);
    assert.equal(menu.getAttribute('role'), 'menu');
    assert.equal(pill.getAttribute('aria-expanded'), 'true');
    const items = menu.querySelectorAll('.muse-attach-item');
    assert.equal(items.length, 4);
    const titles = items.map((b) => b.querySelector('.ti').textContent);
    assert.deepEqual(titles, ['Añadir archivo adjunto', 'Añadir carpeta', 'Pegar desde el portapapeles', 'Conectores']);
    // Conectores está deshabilitado de forma honesta.
    assert.equal(items[3].getAttribute('aria-disabled'), 'true');
    // El pie explica que sigue pasando por el chat.
    assert.ok(menu.querySelector('.muse-attach-foot').textContent.includes('chat'));
    // Segundo clic en el pill cierra (toggle).
    pill.click();
    assert.equal(doc.body.querySelector('.muse-attach-menu'), null);
    assert.equal(pill.getAttribute('aria-expanded'), 'false');
    // "Añadir archivo adjunto" pulsa el input de la página (el picker de GNOME).
    pill.click();
    doc.body.querySelector('.muse-attach-item').click();
    assert.equal(inputClicks, 1);
    assert.equal(doc.body.querySelector('.muse-attach-menu'), null, 'el menú se cierra tras elegir');
    // Esc con el menú abierto lo cierra y devuelve el foco al pill.
    pill.click();
    assert.ok(doc.body.querySelector('.muse-attach-menu'));
    doc.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }));
    assert.equal(doc.body.querySelector('.muse-attach-menu'), null);
    // Click fuera del menú lo cierra.
    pill.click();
    assert.ok(doc.body.querySelector('.muse-attach-menu'));
    // En un navegador real el click burbujea body -> document; el DOM falso no
    // burbujea, así que lo despachamos donde está el listener (document).
    doc.dispatchEvent(new FakeEvent('click', { bubbles: true }));
    assert.equal(doc.body.querySelector('.muse-attach-menu'), null);
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('"Añadir carpeta" crea un input webkitdirectory y entrega sus archivos al input de la página', () => {
  const { doc, fileInput } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    let delivered = null;
    let changes = 0;
    fileInput.addEventListener('change', () => { changes += 1; });
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: [], status: {} });
    doc.body.querySelector('.muse-attach-btn').click();
    const items = doc.body.querySelector('.muse-attach-menu').querySelectorAll('.muse-attach-item');
    items[1].click(); // Añadir carpeta
    const folder = doc.body.querySelector('input[webkitdirectory]');
    assert.ok(folder, 'debe existir el input de carpeta');
    assert.equal(folder.getAttribute('webkitdirectory'), '');
    // Simular que el usuario eligió archivos.
    const a = { name: 'a.txt' }; const b = { name: 'b.txt' };
    folder.files = [a, b];
    folder.dispatchEvent(new FakeEvent('change'));
    assert.equal(changes, 1);
    assert.equal(fileInput.files.length, 2);
    assert.equal(fileInput.files[1], b);
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('sin "+" en la página (layout nuevo): no se toca nada y Flow usa la heurística de micro/enviar', () => {
  const { doc, row, mic, send } = makeComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: [], status: {} });
    assert.equal(handle.status().attachButton, false);
    assert.equal(handle.status().pageAttachHidden, false);
    assert.equal(doc.body.querySelector('.muse-attach-btn'), null);
    assert.equal(row.children[1].className, 'muse-flow-btn');
    assert.equal(row.children[0], mic);
    assert.equal(row.children[2], send);
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('installFlowUI sin document devuelve null', () => {
  delete globalThis.document;
  assert.equal(flow.installFlowUI({ builtIns: [], customs: [], status: {} }), null);
});
