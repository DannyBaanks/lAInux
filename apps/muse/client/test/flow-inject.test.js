'use strict';

// Tests for the Flow menu (flow-inject.js): pure helpers + the full
// install/menu/run/finish/undo cycle + the routine editor, against a minimal
// fake DOM (no jsdom: the client has no dependencies).
const test = require('node:test');
const assert = require('node:assert/strict');
const flow = require('../flow-inject');
const flowsJson = require('../flows.json');
const { FlowStore } = require('../flow-store');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- minimal fake DOM ----------
class FakeEvent {
  constructor(type, opts = {}) {
    this.type = type;
    this.key = opts.key;
    this.bubbles = !!opts.bubbles;
    this.cancelable = !!opts.cancelable;
    this.defaultPrevented = false;
    this.target = null;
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
    placeholder: '',
    checked: false,
    disabled: false,
    isContentEditable: false,
    offsetParent: {},
    offsetWidth: 300,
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
      if (!ev.target) ev.target = this;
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
    dispatchEvent(ev) {
      if (!ev.target) ev.target = this;
      for (const fn of this._listeners[ev.type] || []) fn(ev);
      return true;
    },
    activeElement: null,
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

const ROUTINES = [
  { id: 'revisar-ci', monogram: 'CI', title: 'Revisar CI', description: 'CI', prompt: 'Revisa el CI por favor.' },
  { id: 'resumir-gmail', monogram: 'GM', title: 'Resumir Gmail', description: 'Gmail', prompt: 'Resume Gmail por favor.', needsTurn: true },
];

// broker falso síncrono para los tests
function fakeBroker() {
  return {
    list: () => ({ routines: ROUTINES, source: 'profile' }),
    save: (routines) => ({ ok: true, routines }),
  };
}

// ---------- pure helpers ----------
test('flows.json: la plantilla es válida y única', () => {
  const v = flow.validateFlows(flowsJson);
  assert.deepEqual(v, { ok: true, errors: [] });
  assert.ok(flowsJson.routines.length >= 3);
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

test('normalizeRoutine: recorta, deriva monograma e id, y valida', () => {
  const n = flow.normalizeRoutine({ id: '  Mi Rutina ', title: '  Checar disco  ', prompt: ' x ', description: '  ' });
  assert.equal(n.ok, true);
  assert.equal(n.routine.id, 'mi-rutina');
  assert.equal(n.routine.monogram, 'CH');
  assert.equal(n.routine.prompt, 'x');
  assert.equal(n.routine.description, '');
  assert.equal(n.routine.needsTurn, false);
  const bad = flow.normalizeRoutine({ id: 'x', title: '', prompt: '' });
  assert.equal(bad.ok, false);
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
test('findSendButton: un "+" sin type (submit por defecto) no gana a "Enviar"', () => {
  const row = makeEl('div');
  // <button> without a type attribute: the DOM property says "submit".
  const plus = makeEl('button', { 'aria-label': 'Adjuntar archivo' });
  plus.type = 'submit';
  const pill = makeEl('button', { class: 'muse-attach-btn', 'aria-label': 'Añadir al mensaje' });
  const mic = makeEl('button', { 'aria-label': 'Micrófono' });
  mic.type = 'submit';
  const send = makeEl('button', { 'aria-label': 'Enviar' });
  send.type = 'submit';
  [plus, pill, mic, send].forEach((b) => row.appendChild(b));
  assert.equal(flow.findSendButton(row), send);

  // No label anywhere: an explicit type="submit" attribute is next...
  const row2 = makeEl('div');
  const a = makeEl('button', { 'aria-label': 'Adjuntar archivo' });
  a.type = 'submit';
  const go = makeEl('button', { type: 'submit' });
  go.type = 'submit';
  const b = makeEl('button');
  b.type = 'submit';
  [a, go, b].forEach((x) => row2.appendChild(x));
  assert.equal(flow.findSendButton(row2), go);

  // ...and the last resort is the last button that is not ours or hidden by us.
  const row3 = makeEl('div');
  const icon = makeEl('button');
  const hidden = makeEl('button', { 'data-muse-flow-hidden': '1' });
  const ours = makeEl('button', { class: 'muse-attach-btn' });
  [icon, hidden, ours].forEach((x) => row3.appendChild(x));
  assert.equal(flow.findSendButton(row3), icon);
});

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

// ---------- flow-store ----------
test('FlowStore: la plantilla se copia al perfil (ensure) y el perfil manda', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowstore-'));
  try {
    const tpl = path.join(dir, 'template.json');
    fs.writeFileSync(tpl, JSON.stringify(flowsJson));
    const store = new FlowStore({ profileDir: dir, templateFile: tpl });
    // Sin archivo en el perfil: cae a la plantilla.
    assert.equal(store.load().source, 'template');
    assert.equal(store.load().routines.length, flowsJson.routines.length);
    // ensure() copia la plantilla al perfil una sola vez.
    assert.equal(store.ensure(), true);
    assert.equal(store.ensure(), false);
    assert.equal(store.load().source, 'profile');
    // El archivo quedó con permisos restrictivos y JSON válido.
    const st = fs.statSync(store.file);
    assert.equal(st.mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(store.file, 'utf8')).routines.map((r) => r.id), flowsJson.routines.map((r) => r.id));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('FlowStore: save valida y rechaza rutinas rotas sin tocar el archivo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowstore-'));
  try {
    const store = new FlowStore({ profileDir: dir, templateFile: null });
    assert.equal(store.save([{ id: 'a', title: 'A', prompt: 'p' }]).ok, true);
    const before = fs.readFileSync(store.file, 'utf8');
    const bad = store.save([{ id: 'a', title: 'A', prompt: '' }]);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.length >= 1);
    assert.equal(fs.readFileSync(store.file, 'utf8'), before, 'el archivo no cambia con un save inválido');
    // upsert reemplaza por id; remove borra; unknown id falla.
    assert.equal(store.upsert({ id: 'a', title: 'A2', prompt: 'p2' }).ok, true);
    assert.equal(store.load().routines[0].title, 'A2');
    assert.equal(store.remove('a').ok, true);
    assert.equal(store.load().routines.length, 0);
    assert.equal(store.remove('no-existe').ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- instalación: un solo pill, menú con subpaneles ----------
test('install con "+": lo oculta sin removerlo, y NUESTRO pill toma su lugar (sin botón Flow aparte)', () => {
  const { doc, leftRow, attach } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: ROUTINES, status: {}, broker: fakeBroker() });
    const st = handle.status();
    assert.equal(st.installed, true);
    assert.equal(st.attached, true);
    assert.equal(st.composerFound, true);
    assert.equal(st.menuButton, true);
    assert.equal(st.pageAttachHidden, true);
    assert.equal(st.pane, null);
    assert.equal(st.routinesSource, 'profile');
    assert.deepEqual(st.routines, ['revisar-ci', 'resumir-gmail']);
    // El "+" original sigue en el DOM (React lo necesita), oculto.
    assert.ok(attach.parentElement, 'el botón original no debe removerse');
    assert.equal(attach.style.getPropertyValue('display'), 'none');
    assert.equal(attach.getAttribute('aria-hidden'), 'true');
    // Nuestro pill está justo después del original, dentro de la misma fila.
    const pill = leftRow.querySelector('.muse-attach-btn');
    assert.ok(pill);
    assert.equal(pill.getAttribute('aria-haspopup'), 'menu');
    assert.equal(pill.getAttribute('aria-expanded'), 'false');
    assert.equal(pill.parentElement, leftRow);
    // NO existe ningún botón Flow suelto en la fila: solo el pill del clip.
    assert.equal(doc.body.querySelectorAll('.muse-flow-btn').length, 0);
    const visibleOrder = leftRow.children.filter((c) => c !== attach).map((c) => c.className.split(' ')[0]);
    assert.deepEqual(visibleOrder, ['muse-attach-btn']);
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('menú: abre con la lista completa, "Rutinas Flow >" abre el subpanel y Esc cierra todo', () => {
  const { doc, fileInput } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    let inputClicks = 0;
    fileInput.addEventListener('click', () => { inputClicks += 1; });
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: ROUTINES, status: {}, broker: fakeBroker() });
    const pill = doc.body.querySelector('.muse-attach-btn');
    // Clic en el pill abre el menú principal.
    pill.click();
    let menu = doc.body.querySelector('.muse-menu');
    assert.ok(menu);
    assert.equal(menu.getAttribute('role'), 'menu');
    assert.equal(pill.getAttribute('aria-expanded'), 'true');
    let items = menu.querySelectorAll('.muse-menu-item');
    assert.equal(items.length, 5);
    const titles = items.map((b) => b.querySelector('.ti').textContent);
    assert.deepEqual(titles, ['Añadir archivo adjunto', 'Añadir carpeta', 'Pegar desde el portapapeles', 'Conectores', 'Rutinas Flow']);
    // Conectores is a real entry now (IsyMCP + the Modo Flow switch live
    // inside); Rutinas Flow opens its own subpanel.
    assert.equal(items[3].getAttribute('aria-disabled'), null, 'Conectores must be clickable');
    assert.ok(items[3].querySelector('.chev'), 'Conectores still opens a subpanel');
    items[4].click();
    let sub = doc.body.querySelector('.muse-menu.is-sub');
    assert.ok(sub, 'el subpanel de rutinas debe abrirse');
    assert.equal(doc.body.querySelectorAll('.muse-menu').length, 1, 'solo el subpanel queda en el DOM');
    const subItems = sub.querySelectorAll('.muse-menu-item');
    assert.equal(subItems.length, 3); // dos rutinas + editar
    assert.equal(subItems[0].querySelector('.mono').textContent, 'CI');
    assert.equal(subItems[1].querySelector('.tag').textContent, 'turno');
    // Volver re-renderiza el menú principal (el fake DOM no soporta selectores
    // descendentes: tomamos el botón back por clase única).
    sub.querySelector('.back').click();
    const backToMain = doc.body.querySelector('.muse-menu');
    assert.ok(backToMain);
    assert.equal(backToMain.classList.contains('is-sub'), false, 'el menú principal no es un subpanel');
    assert.equal(doc.body.querySelectorAll('.muse-menu').length, 1);
    // "Añadir archivo adjunto" pulsa el input de la página y cierra el menú.
    doc.body.querySelector('.muse-menu-item').click();
    assert.equal(inputClicks, 1);
    assert.equal(doc.body.querySelector('.muse-menu'), null, 'el menú se cierra tras elegir');
    assert.equal(pill.getAttribute('aria-expanded'), 'false');
    // Esc con el menú abierto lo cierra.
    pill.click();
    assert.ok(doc.body.querySelector('.muse-menu'));
    doc.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }));
    assert.equal(doc.body.querySelector('.muse-menu'), null);
    // Click fuera del menú lo cierra.
    pill.click();
    assert.ok(doc.body.querySelector('.muse-menu'));
    doc.dispatchEvent(new FakeEvent('click', { bubbles: true }));
    assert.equal(doc.body.querySelector('.muse-menu'), null);
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('ciclo completo: correr una rutina desde el subpanel, streaming, terminar, deshacer', async () => {
  const { doc, textarea, send } = makeAttachComposerDoc();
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
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: ROUTINES, status: {}, broker: fakeBroker() });
    handle.openRoutines();
    const sub = doc.body.querySelector('.muse-menu.is-sub');
    assert.ok(sub);
    const items = sub.querySelectorAll('.muse-menu-item');
    items[0].click();
    assert.equal(textarea.value, 'Revisa el CI por favor.');
    assert.equal(sent, 1);
    assert.equal(handle.status().running, 'revisar-ci');
    assert.equal(handle.status().pane, null, 'el menú se cerró al correr');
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

test('editor: crear una rutina nueva vía broker, y borrarla', () => {
  const { doc } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    const saved = [];
    const broker = {
      list: () => ({ routines: ROUTINES.slice(), source: 'profile' }),
      save: (routines) => { saved.push(routines); return { ok: true, routines }; },
    };
    handle = flow.installFlowUI({ customs: ROUTINES, status: {}, broker });
    handle.openRoutines();
    // "Editar rutinas…" abre la lista del editor.
    let sub = doc.body.querySelector('.muse-menu.is-sub');
    sub.querySelectorAll('.muse-menu-item').find((b) => b.getAttribute('data-muse-action') === 'open-editor').click();
    let editor = doc.body.querySelector('.muse-menu.is-editor');
    assert.ok(editor);
    assert.equal(editor.querySelectorAll('.muse-editor-row').length, 2);
    // Nueva rutina -> formulario.
    const addBtn = editor.querySelectorAll('button').find((b) => b.getAttribute('data-muse-action') === 'new-routine');
    addBtn.click();
    editor = doc.body.querySelector('.muse-menu.is-editor');
    const textInputs = editor.querySelectorAll('input').filter((i) => i.type === 'text');
    assert.ok(textInputs.length >= 1, 'el formulario de alta debe abrirse');
    // Llenar el formulario: el primer input de texto = título, textarea = prompt.
    const title = textInputs[0];
    title.value = 'Checar disco';
    const prompt = editor.querySelector('textarea');
    prompt.value = 'Dime cuánto espacio libre queda.';
    const saveBtn = editor.querySelectorAll('button').find((b) => b.getAttribute('data-muse-action') === 'save');
    saveBtn.click();
    // El broker recibió 3 rutinas (2 + la nueva).
    assert.equal(saved.length, 1);
    assert.equal(saved[0].length, 3);
    const nueva = saved[0].find((r) => r.title === 'Checar disco');
    assert.equal(nueva.id, 'checar-disco');
    assert.equal(nueva.monogram, 'CH');
    assert.equal(handle.status().routines.length, 3);
    // Borrar la rutina recién creada desde el editor.
    handle.openRoutines();
    sub = doc.body.querySelector('.muse-menu.is-sub');
    sub.querySelectorAll('.muse-menu-item').find((b) => b.getAttribute('data-muse-action') === 'open-editor').click();
    editor = doc.body.querySelector('.muse-menu.is-editor');
    assert.equal(editor.querySelectorAll('.muse-editor-row').length, 3);
    const del = editor.querySelectorAll('.muse-editor-row')[2].querySelectorAll('button').find((b) => b.getAttribute('data-muse-action') === 'delete');
    del.click();
    assert.equal(saved.length, 2);
    assert.equal(saved[1].length, 2);
    assert.equal(handle.status().routines.length, 2);
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('editor: validar en el propio formulario (sin title falla y muestra el error)', () => {
  const { doc } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    const saved = [];
    const broker = {
      list: () => ({ routines: [], source: 'profile' }),
      save: (routines) => { saved.push(routines); return { ok: true, routines }; },
    };
    handle = flow.installFlowUI({ customs: [], status: {}, broker });
    handle.openRoutines();
    let sub = doc.body.querySelector('.muse-menu.is-sub');
    // Sin rutinas, el botón "Editar rutinas…" es el único con hook.
    sub.querySelectorAll('.muse-menu-item').find((b) => b.getAttribute('data-muse-action') === 'open-editor').click();
    let editor = doc.body.querySelector('.muse-menu.is-editor');
    const addBtn = editor.querySelectorAll('button').find((b) => b.getAttribute('data-muse-action') === 'new-routine');
    addBtn.click();
    editor = doc.body.querySelector('.muse-menu.is-editor');
    const saveBtn = editor.querySelectorAll('button').find((b) => b.getAttribute('data-muse-action') === 'save');
    saveBtn.click(); // sin título ni prompt
    assert.equal(saved.length, 0, 'nada llega al broker sin validación');
    // Tras el fallo el pane se re-renderiza: hay que releerlo del DOM.
    const form = doc.body.querySelector('.muse-menu.is-editor');
    assert.ok(form, 'el formulario sigue abierto');
    assert.ok(form.querySelector('.err'), 'el error de validación se muestra en el formulario');
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('sin "+" en la página (layout nuevo): nuestro pill entra antes del micro, y no hay botón Flow', () => {
  const { doc, row, mic, send } = makeComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: ROUTINES, status: {}, broker: fakeBroker() });
    const st = handle.status();
    assert.equal(st.menuButton, true);
    assert.equal(st.pageAttachHidden, false);
    assert.equal(st.attached, true);
    assert.equal(doc.body.querySelectorAll('.muse-flow-btn').length, 0);
    const pill = row.querySelector('.muse-attach-btn');
    assert.ok(pill, 'nuestro pill debe existir aunque no haya "+"');
    assert.equal(row.children[0], pill, 'el pill entra como primer control de la fila');
    assert.equal(row.children[1], mic);
    assert.equal(row.children[2], send);
    // El menú funciona igual.
    pill.click();
    assert.ok(doc.body.querySelector('.muse-menu'));
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('install sin compositor: instalado pero no adjunto, y no rompe nada', () => {
  const doc = makeDocument();
  installGlobals(doc);
  try {
    const handle = flow.installFlowUI({ builtIns: ROUTINES, customs: ROUTINES, status: {} });
    assert.ok(handle);
    assert.equal(handle.status().attached, false);
    assert.equal(handle.status().composerFound, false);
    // Segunda instalación devuelve el mismo handle (guardia anti-doble).
    assert.equal(flow.installFlowUI({ builtIns: ROUTINES, customs: ROUTINES, status: {} }), handle);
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

test('findAttachButton / findFileInput localizan el "+" y el input oculto de la página', () => {
  const { doc, textarea, attach, fileInput } = makeAttachComposerDoc();
  assert.equal(flow.findAttachButton(doc, textarea), attach);
  assert.equal(flow.findFileInput(doc), fileInput);
  attach.setAttribute('aria-label', 'Attach file');
  assert.equal(flow.findAttachButton(doc, textarea), attach);
  attach.setAttribute('aria-label', '');
  assert.equal(flow.findAttachButton(doc, textarea), null);
});

test('injectFiles entrega los archivos al input de la página y dispara change', () => {
  const { fileInput } = makeAttachComposerDoc();
  const fakeFile = { name: 'a.txt' };
  let changes = 0;
  fileInput.addEventListener('change', () => { changes += 1; });
  const win = { Event: FakeEvent };
  assert.equal(flow.injectFiles(fileInput, [fakeFile], win), true);
  assert.equal(fileInput.files.length, 1);
  assert.equal(fileInput.files[0], fakeFile);
  assert.equal(changes, 1);
  assert.equal(flow.injectFiles(fileInput, [], win), false);
  assert.equal(flow.injectFiles(null, [fakeFile], win), false);
});

test('"Añadir carpeta" crea un input webkitdirectory y entrega sus archivos al input de la página', () => {
  const { doc, fileInput } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    let changes = 0;
    fileInput.addEventListener('change', () => { changes += 1; });
    handle = flow.installFlowUI({ builtIns: ROUTINES, customs: ROUTINES, status: {} });
    doc.body.querySelector('.muse-attach-btn').click();
    const items = doc.body.querySelector('.muse-menu').querySelectorAll('.muse-menu-item');
    items[1].click(); // Añadir carpeta
    const folder = doc.body.querySelector('input[webkitdirectory]');
    assert.ok(folder, 'debe existir el input de carpeta');
    assert.equal(folder.getAttribute('webkitdirectory'), '');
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

test('installFlowUI sin document devuelve null', () => {
  delete globalThis.document;
  assert.equal(flow.installFlowUI({ builtIns: [], customs: [], status: {} }), null);
});

// ---------- broker por el preload (el camino real en la GUI) ----------
test('el broker del preload (window.__museFlowBrokerIPC__) manda sobre config.broker', async () => {
  const { doc } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    // Simula lo que el contextBridge expone en la página real (asíncrono).
    const fromPreload = { routines: [{ id: 'del-preload', monogram: 'PP', title: 'Del preload', description: 'x', prompt: 'p' }], source: 'profile' };
    let saved = null;
    globalThis.__museFlowBrokerIPC__ = {
      list: () => Promise.resolve(fromPreload),
      save: (routines) => { saved = routines; return Promise.resolve({ ok: true, routines }); },
    };
    const configBroker = { list: () => ({ routines: [], source: 'config' }), save: () => ({ ok: false }) };
    handle = flow.installFlowUI({ customs: [], status: {}, broker: configBroker });
    await sleep(10);
    // El preload está disponible: sus rutinas son las que valen.
    assert.deepEqual(handle.status().routines, ['del-preload']);
    assert.equal(handle.status().routinesSource, 'profile');
    // Guardar desde el editor va al preload, no al broker de config.
    handle.openRoutines();
    const sub = doc.body.querySelector('.muse-menu');
    sub.querySelectorAll('.muse-menu-item').find((b) => b.getAttribute('data-muse-action') === 'open-editor').click();
    let editor = doc.body.querySelector('.muse-menu.is-editor');
    editor.querySelectorAll('button').find((b) => b.getAttribute('data-muse-action') === 'new-routine').click();
    editor = doc.body.querySelector('.muse-menu.is-editor');
    const texts = editor.querySelectorAll('input').filter((i) => i.type === 'text');
    texts[0].value = 'Nueva del preload';
    editor.querySelector('textarea').value = 'haz algo';
    editor.querySelectorAll('button').find((b) => b.getAttribute('data-muse-action') === 'save').click();
    await sleep(10);
    assert.ok(saved, 'el preload recibió el guardado');
    assert.equal(saved.length, 2);
    assert.equal(saved[1].title, 'Nueva del preload');
  } finally {
    delete globalThis.__museFlowBrokerIPC__;
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

test('sin preload y sin broker: el editor avisa y no inventa un guardado', () => {
  const { doc } = makeAttachComposerDoc();
  installGlobals(doc);
  let handle = null;
  try {
    handle = flow.installFlowUI({ customs: ROUTINES, status: {} });
    handle.openRoutines();
    const sub = doc.body.querySelector('.muse-menu');
    sub.querySelectorAll('.muse-menu-item').find((b) => b.getAttribute('data-muse-action') === 'open-editor').click();
    const editor = doc.body.querySelector('.muse-menu.is-editor');
    const del = editor.querySelectorAll('.muse-editor-row')[0].querySelectorAll('button').find((b) => b.getAttribute('data-muse-action') === 'delete');
    del.click();
    // Sin canal de guardado, el chip de error lo dice y la lista no cambia.
    const chip = doc.body.querySelector('.muse-flow-chip');
    assert.ok(chip, 'se avisa del fallo');
    assert.ok(chip.querySelector('.tx').innerHTML.includes('No pude'));
    assert.deepEqual(handle.status().routines, ['revisar-ci', 'resumir-gmail']);
  } finally {
    if (handle && handle.destroy) handle.destroy();
    cleanupGlobals();
  }
});

// ---------- regresiones encontradas al verificar en vivo ----------
test('normalizeRoutine deriva el id del título cuando no se lo pasan', () => {
  const n = flow.normalizeRoutine({ title: 'Checar Disco', prompt: 'x' });
  assert.equal(n.ok, true, 'una rutina sin id explícito debe ser válida');
  assert.equal(n.routine.id, 'checar-disco');
  // Un id explícito se respeta (normalizado).
  const m = flow.normalizeRoutine({ id: 'Mi ID Raro', title: 'T', prompt: 'x' });
  assert.equal(m.routine.id, 'mi-id-raro');
});

test('FlowStore + normalizeRoutine de punta a punta en disco', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowe2e-'));
  try {
    const store = new FlowStore({ profileDir: dir, templateFile: path.join(__dirname, '..', 'flows.json') });
    assert.equal(store.ensure(), true);
    const cur = store.load().routines;
    const n = flow.normalizeRoutine({ title: 'Checar disco', prompt: 'Dime cuánto espacio queda.' });
    assert.equal(n.ok, true);
    const res = store.save(cur.concat([n.routine]));
    assert.equal(res.ok, true);
    assert.equal(res.routines.length, cur.length + 1);
    // Persistió y se relee igual desde el disco.
    const again = new FlowStore({ profileDir: dir, templateFile: null }).load();
    assert.ok(again.routines.some((r) => r.id === 'checar-disco'));
    // Borrar y volver a la plantilla.
    assert.equal(store.remove('checar-disco').ok, true);
    assert.equal(store.reset().ok, true);
    assert.equal(store.load().routines.length, cur.length);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
