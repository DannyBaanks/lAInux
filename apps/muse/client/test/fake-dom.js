'use strict';

// Minimal fake DOM shared by the client tests (no jsdom: the client has no
// dependencies). Extracted from flow-inject.test.js so the Conectores and
// switch tests drive the SAME DOM the rest of the suite already trusts.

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

module.exports = { FakeEvent, FakeMutationObserver, makeDocument, makeEl, setConnected, queryAllFrom, matches };
