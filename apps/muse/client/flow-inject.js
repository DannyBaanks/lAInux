'use strict';

// Flow picker for the Muse desktop shell (lAInux).
//
// Injected by main.js into the muse.ai page (executeJavaScript, main world).
// Not a fork: the page's own composer + send button do the work. This only
// adds a Flow button next to the microphone and a picker of routine prompts.
// Everything a routine does goes through the chat, so approvals, receipts
// and the undo log apply exactly as if Danny had typed the prompt himself.
//
// A routine never widens a grant and never touches flow.json/turn.json:
// those live in the protected authority directory and only the operator
// (terminal, Telegram, or the approval dialog's turn button) can switch
// them on. The picker only READS their status (passed in the config) so
// Danny always sees whether a turn/flow is active. No invisible modes.
//
// The UI is built with DOM APIs (textContent), never innerHTML from data:
// routine titles and descriptions cannot inject markup into the page.
//
// If anything here fails, it fails closed: the button simply does not
// appear and the page works exactly as before. Diagnostics:
// window.__museFlow.status() in DevTools.
(function (global) {
  // ---------- pure helpers (unit-tested in Node) ----------
  function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

  function validateFlows(data) {
    var errors = [];
    if (!isObject(data)) return { ok: false, errors: ['flows.json debe ser un objeto'] };
    if (!Array.isArray(data.routines)) return { ok: false, errors: ['falta routines: []'] };
    var ids = [];
    data.routines.forEach(function (r, i) {
      if (!isObject(r)) { errors.push('rutina ' + i + ': no es un objeto'); return; }
      if (typeof r.id !== 'string' || !r.id) errors.push('rutina ' + i + ': falta id');
      else ids.push(r.id);
      if (typeof r.title !== 'string' || !r.title) errors.push('rutina ' + (r.id || i) + ': falta title');
      if (typeof r.prompt !== 'string' || !r.prompt) errors.push('rutina ' + (r.id || i) + ': falta prompt');
      if (r.needsTurn !== undefined && typeof r.needsTurn !== 'boolean') errors.push('rutina ' + (r.id || i) + ': needsTurn debe ser boolean');
    });
    ids.forEach(function (id, i) { if (ids.indexOf(id) !== i) errors.push('id duplicado: ' + id); });
    return { ok: errors.length === 0, errors: errors };
  }

  function mergeRoutines(builtIns, customs) {
    var map = {};
    var order = [];
    (builtIns || []).forEach(function (r) {
      if (r && r.id && !map[r.id]) { map[r.id] = r; order.push(r.id); }
    });
    (customs || []).forEach(function (r) {
      if (!r || !r.id) return;
      if (!map[r.id]) order.push(r.id);
      map[r.id] = r; // a custom routine with the same id replaces the built-in
    });
    return order.map(function (id) { return map[id]; });
  }

  function buildRoutinePrompt(routine) {
    var prompt = String(routine.prompt || '');
    if (routine.needsTurn) {
      prompt += '\n\nSi necesitas escribir archivos o correr shell, pídeme el turno con el diálogo de aprobación (botón "Aprobar todo este turno") en la primera aprobación; fuera de mis carpetas autorizadas sigue preguntando cada vez.';
    }
    return prompt;
  }

  function formatRemaining(ms) {
    if (!isFinite(ms) || ms <= 0) return '0:00';
    var s = Math.ceil(ms / 1000);
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }

  function undoRequestText(flowTitle) {
    return 'Deshaz los cambios del último flow (' + flowTitle + '): usa el undo log del daemon (muse-node undo list y muse-node undo <seq> para cada cambio reversible). Los shell.exec no se deshacen solos: dime qué hicieron para revisarlo a mano.';
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ---------- DOM helpers (doc/win are parameters so tests can inject fakes) ----------
  function queryAll(doc, selector) {
    try { return Array.prototype.slice.call(doc.querySelectorAll(selector)); } catch (e) { return []; }
  }
  function query(doc, selector) {
    try { return doc.querySelector(selector); } catch (e) { return null; }
  }

  function isVisible(el) {
    if (!el || el.disabled) return false;
    try {
      if (el.offsetParent !== null) return true;
      var rects = el.getClientRects ? el.getClientRects() : [];
      return rects.length > 0;
    } catch (e) { return true; }
  }

  function findComposer(doc) {
    var selectors = [
      'textarea[aria-label], textarea[placeholder]',
      '[contenteditable="true"][role="textbox"], [contenteditable="true"]',
      'textarea',
    ];
    for (var s = 0; s < selectors.length; s++) {
      var list = queryAll(doc, selectors[s]);
      for (var i = 0; i < list.length; i++) {
        if (isVisible(list[i])) return list[i];
      }
    }
    return null;
  }

  function closestButtonRow(el) {
    var node = el;
    for (var i = 0; i < 6 && node; i++) {
      node = node.parentElement;
      if (!node || !node.querySelectorAll) break;
      if (node.querySelectorAll('button').length) return node;
    }
    return null;
  }

  function buttonLabel(b) {
    return ((b.getAttribute ? b.getAttribute('aria-label') || '' : '') + ' ' + (b.title || '') + ' ' + (b.textContent || '')).toLowerCase();
  }

  function findMicButton(row) {
    if (!row) return null;
    var buttons = row.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      if (/micr|voz|voice|audio|dictad/.test(buttonLabel(buttons[i]))) return buttons[i];
    }
    return null;
  }

  function findSendButton(row) {
    if (!row) return null;
    var buttons = row.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      if (/enviar|send|submit/.test(buttonLabel(buttons[i]))) return buttons[i];
      if (buttons[i].type === 'submit') return buttons[i];
    }
    return buttons.length ? buttons[buttons.length - 1] : null;
  }

  // The Flow chip has its own "Parar" button: never mistake our own UI for
  // the page's stop button, or a running flow would never be seen as done.
  function isFlowOwned(el) {
    var node = el;
    while (node) {
      var cls = node.className || '';
      if (typeof cls === 'string' && cls.indexOf('muse-flow-') !== -1) return true;
      node = node.parentElement;
    }
    return false;
  }

  function findStopButton(doc) {
    var buttons = queryAll(doc, 'button');
    for (var i = 0; i < buttons.length; i++) {
      if (isFlowOwned(buttons[i])) continue;
      if (/detener|stop|parar/.test(buttonLabel(buttons[i]))) return buttons[i];
    }
    return null;
  }

  // ---------- attach (the page's own "+" button and its file input) ----------
  // The official composer has a ghost "+" (aria-label "Adjuntar archivo" /
  // "Attach file") that opens the OS file picker directly. We never remove it
  // (React owns it); we hide it and put our own pill in its place whose menu
  // drives the SAME hidden <input type=file> so Meta's upload path is untouched.
  var ATTACH_LABEL = /adjuntar|attach|a\u00f1adir archivo|add file|anexar|anexo|subir|upload|pi\u00e8ce jointe|datei hinzuf\u00fcgen|allega|\u9644\u4ef6|\u6dfb\u52a0/i;

  function findAttachButton(doc, composer) {
    // Prefer the button row that holds the composer; fall back to the page.
    var scopes = [];
    var row = composer ? closestButtonRow(composer) : null;
    if (row) scopes.push(row);
    scopes.push(doc);
    for (var s = 0; s < scopes.length; s++) {
      var buttons = queryAll(scopes[s], 'button');
      for (var i = 0; i < buttons.length; i++) {
        if (isFlowOwned(buttons[i])) continue;
        var label = (buttons[i].getAttribute ? buttons[i].getAttribute('aria-label') || '' : '');
        if (!label) continue; // only trust the explicit aria-label, never the svg shape
        if (ATTACH_LABEL.test(label)) return buttons[i];
      }
    }
    return null;
  }

  function findFileInput(doc) {
    var inputs = queryAll(doc, 'input[type="file"]');
    for (var i = 0; i < inputs.length; i++) {
      // Meta's input sits inside the composer tree (class sr-only). Skip inputs
      // that are visually rendered on purpose (e.g. a settings page uploader).
      var cls = inputs[i].className || '';
      if (typeof cls === 'string' && (cls.indexOf('sr-only') !== -1 || cls.indexOf('hidden') !== -1 || cls.indexOf('visually-hidden') !== -1)) return inputs[i];
    }
    return inputs.length ? inputs[0] : null;
  }

  // Hand files to the page's own input. React listens for `change` on the
  // input (via the root); after handling it clears input.files, so we must
  // not read it back to know whether it worked. Returns true when the
  // assignment + dispatch did not throw.
  function injectFiles(input, files, win) {
    if (!input || !files || !files.length) return false;
    try {
      var DT = win && win.DataTransfer;
      if (DT) {
        var dt = new DT();
        for (var i = 0; i < files.length; i++) dt.items.add(files[i]);
        input.files = dt.files;
      } else {
        input.files = files;
      }
      var Ev = (win && win.InputEvent) || (win && win.Event);
      input.dispatchEvent(new Ev('change', { bubbles: true }));
      return true;
    } catch (e) {
      console.warn('[muse-flow] no se pudieron entregar los archivos al compositor:', e);
      return false;
    }
  }

  function setComposerText(editable, text, win) {
    try {
      var proto = null;
      if (editable.tagName === 'TEXTAREA' && win.HTMLTextAreaElement) proto = win.HTMLTextAreaElement.prototype;
      else if (editable.isContentEditable && win.HTMLElement) proto = win.HTMLElement.prototype;
      if (proto) {
        var desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(editable, text);
        else if ('value' in editable) editable.value = text;
        else editable.textContent = text;
      } else if ('value' in editable) editable.value = text;
      else editable.textContent = text;
    } catch (e) {
      try { editable.value = text; } catch (e2) { try { editable.textContent = text; } catch (e3) { return false; } }
    }
    try { editable.dispatchEvent(new win.Event('input', { bubbles: true, cancelable: true })); } catch (e) { /* old engine: value is already set */ }
    var current = editable.value !== undefined && editable.value !== '' ? editable.value : editable.textContent;
    return current === text;
  }

  function submitComposer(editable, doc, win) {
    var row = closestButtonRow(editable);
    var send = findSendButton(row);
    if (send) { send.click(); return { ok: true, via: 'send-button' }; }
    try {
      editable.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      return { ok: true, via: 'enter-key' };
    } catch (e) { return { ok: false, via: 'none' }; }
  }

  // ---------- UI (browser only) ----------
  var CSS = [
    '.muse-flow-btn{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 11px;border:1px solid rgba(57,255,136,.45);border-radius:999px;background:rgba(57,255,136,.08);color:#39ff88;font:600 13px/1 -apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;flex:0 0 auto}',
    '.muse-flow-btn:hover{background:rgba(57,255,136,.18)}',
    '.muse-flow-btn:focus-visible{outline:2px solid #39ff88;outline-offset:2px}',
    '.muse-flow-btn .muse-flow-bolt{font-size:15px;line-height:1}',
    '.muse-flow-btn{margin-right:6px}',
    '.muse-attach-btn{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:1px solid rgba(255,255,255,.14);border-radius:999px;background:rgba(255,255,255,.06);color:#f2f2f5;cursor:pointer;flex:0 0 auto;position:relative;transition:background .15s ease,border-color .15s ease}',
    '.muse-attach-btn:hover,.muse-attach-btn:focus-visible{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.28)}',
    '.muse-attach-btn:focus-visible{outline:2px solid #39ff88;outline-offset:2px}',
    '.muse-attach-btn[aria-expanded="true"]{background:rgba(57,255,136,.14);border-color:rgba(57,255,136,.5);color:#39ff88}',
    '.muse-attach-btn svg{width:16px;height:16px;display:block}',
    '.muse-attach-btn .muse-attach-caret{width:10px;height:10px;margin-left:3px;margin-right:-2px;opacity:.7}',
    '.muse-attach-menu{position:absolute;z-index:2147483647;width:300px;max-width:92vw;background:#121218;border:1px solid #26262e;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.55);color:#f2f2f5;font:14px/1.45 -apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden;padding:6px}',
    '.muse-attach-item{display:flex;align-items:center;gap:11px;width:100%;text-align:left;background:none;border:0;border-radius:10px;padding:9px 10px;cursor:pointer;color:#f2f2f5}',
    '.muse-attach-item:hover,.muse-attach-item:focus-visible{background:#1c1c24;outline:none}',
    '.muse-attach-item:focus-visible{box-shadow:inset 0 0 0 2px #39ff88}',
    '.muse-attach-item[aria-disabled="true"]{opacity:.45;cursor:default}',
    '.muse-attach-item[aria-disabled="true"]:hover{background:none}',
    '.muse-attach-ico{flex:0 0 30px;width:30px;height:30px;border-radius:8px;background:rgba(255,255,255,.07);display:flex;align-items:center;justify-content:center;color:#e6e6ea}',
    '.muse-attach-ico svg{width:15px;height:15px}',
    '.muse-attach-item .ti{font-weight:600;font-size:13.5px;display:block}',
    '.muse-attach-item .de{color:#9a9aa5;font-size:12px;margin-top:1px;display:block}',
    '.muse-attach-sep{height:1px;background:#1e1e26;margin:6px 4px}',
    '.muse-attach-foot{padding:8px 12px 8px;color:#9a9aa5;font-size:11.5px;border-top:1px solid #1e1e26;margin:6px -6px -6px}',
    '.muse-attach-item .kbd{margin-left:auto;font:600 10.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#9a9aa5;background:#1e1e26;border:1px solid #2c2c36;border-radius:6px;padding:3px 6px}',
    '.muse-flow-btn.is-running .muse-flow-bolt{animation:muse-flow-spin 1s linear infinite}',
    '@keyframes muse-flow-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}',
    '.muse-flow-picker{position:absolute;z-index:2147483647;width:340px;max-width:92vw;background:#121218;border:1px solid #26262e;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.55);color:#f2f2f5;font:14px/1.45 -apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden}',
    '.muse-flow-picker header{display:flex;align-items:center;gap:8px;padding:12px 14px 8px}',
    '.muse-flow-picker header .t{font-weight:700;font-size:14px}',
    '.muse-flow-picker header .x{margin-left:auto;background:none;border:0;color:#9a9aa5;font-size:18px;cursor:pointer;padding:2px 6px;border-radius:8px}',
    '.muse-flow-picker header .x:hover{color:#f2f2f5;background:#1e1e26}',
    '.muse-flow-status{padding:0 14px 8px;color:#9a9aa5;font-size:12px}',
    '.muse-flow-status b{color:#39ff88;font-weight:600}',
    '.muse-flow-list{padding:4px 8px 8px}',
    '.muse-flow-item{display:flex;gap:10px;width:100%;text-align:left;background:none;border:0;border-radius:10px;padding:9px 8px;cursor:pointer;color:#f2f2f5}',
    '.muse-flow-item:hover,.muse-flow-item:focus-visible{background:#1c1c24;outline:none}',
    '.muse-flow-item:focus-visible{box-shadow:inset 0 0 0 2px #39ff88}',
    '.muse-flow-mono{flex:0 0 30px;width:30px;height:30px;border-radius:8px;background:rgba(57,255,136,.14);color:#39ff88;display:flex;align-items:center;justify-content:center;font:700 11px/1 -apple-system,"Segoe UI",Roboto,sans-serif}',
    '.muse-flow-item .ti{font-weight:650;font-size:13.5px}',
    '.muse-flow-item .de{color:#9a9aa5;font-size:12px;margin-top:1px}',
    '.muse-flow-item .tag{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:999px;border:1px solid rgba(57,255,136,.5);color:#39ff88;font-size:10.5px;font-weight:700;vertical-align:1px}',
    '.muse-flow-foot{padding:8px 14px 12px;color:#9a9aa5;font-size:11.5px;border-top:1px solid #1e1e26}',
    '.muse-flow-chip{display:flex;align-items:center;gap:8px;background:#121218;border:1px solid #26262e;border-left:3px solid #39ff88;border-radius:10px;color:#f2f2f5;font:13px/1.4 -apple-system,"Segoe UI",Roboto,sans-serif;padding:8px 10px;margin:0 0 8px;box-shadow:0 6px 20px rgba(0,0,0,.4)}',
    '.muse-flow-chip.err{border-left-color:#ff5c5c}',
    '.muse-flow-chip .tx{flex:1;min-width:0}',
    '.muse-flow-chip .muted{color:#9a9aa5;font-size:12px}',
    '.muse-flow-chip button{flex:0 0 auto;background:#1e1e26;border:1px solid #2c2c36;color:#f2f2f5;border-radius:8px;padding:6px 10px;font:600 12.5px/1 -apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer}',
    '.muse-flow-chip button:hover{background:#26262f}',
    '.muse-flow-chip button.go{background:#39ff88;color:#04140a;border-color:#39ff88}',
    '.muse-flow-chip.flash{animation:muse-flow-flash .5s ease 2}',
    '@keyframes muse-flow-flash{50%{border-color:#39ff88;box-shadow:0 0 0 3px rgba(57,255,136,.25)}}',
  ].join('\n');

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Inline SVG icons (stroke = currentColor) so the menu has no external assets.
  var ICONS = {
    clip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a5.5 5.5 0 0 1-7.78-7.78l9.19-9.19a3.67 3.67 0 0 1 5.19 5.19l-9.2 9.19a1.83 1.83 0 0 1-2.59-2.59l8.49-8.48"/></svg>',
    caret: '<svg class="muse-attach-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5z"/><path d="M14 2v6h6"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    clipboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/></svg>',
    camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
    plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/></svg>',
  };
  function svgIcon(doc, name) {
    var wrap = doc.createElement('span');
    wrap.setAttribute('aria-hidden', 'true');
    wrap.innerHTML = ICONS[name] || '';
    return wrap;
  }

  function installFlowUI(config) {
    var doc = global.document;
    var win = global;
    if (!doc || !win) return null;
    if (win.__museFlowInstalled) return win.__museFlow || null;
    var rawRoutines = mergeRoutines(config.builtIns || [], config.customs || []);
    var validation = validateFlows({ routines: rawRoutines });
    var routines = rawRoutines;
    if (!validation.ok) {
      console.warn('[muse-flow] rutinas inválidas, se usan solo las válidas:', validation.errors);
      routines = rawRoutines.filter(function (r) { return r && r.id && r.title && r.prompt; });
    }
    var status = config.status || {};
    var state = { running: null, attached: false, composerFound: false, seenStreaming: false, poll: null };

    var style = doc.createElement('style');
    style.setAttribute('data-muse-flow', '1');
    style.textContent = CSS;
    doc.head.appendChild(style);

    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'muse-flow-btn';
    btn.setAttribute('aria-label', 'Flow: rutinas de un toque');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.title = 'Flow — rutinas de un toque';
    btn.appendChild(el(doc, 'span', 'muse-flow-bolt', '\u26a1'));
    btn.appendChild(el(doc, 'span', 'muse-flow-label', 'Flow'));

    var picker = null;
    var chip = null;

    function statusLine() {
      var parts = [];
      var turn = status.turn || {};
      if (turn.active) parts.push('Turno: <b>activo · ' + formatRemaining(turn.remainingMs) + '</b>');
      else parts.push('Turno: apagado');
      var fl = status.flow || {};
      if (fl.active) parts.push('Flow daemon: <b>activo (' + (fl.scope || 'write') + ') · ' + formatRemaining(fl.remainingMs) + '</b>');
      else parts.push('Flow daemon: apagado');
      return parts.join(' &nbsp;·&nbsp; ');
    }

    function closePicker() {
      if (picker && picker.parentElement) picker.parentElement.removeChild(picker);
      picker = null;
      try { btn.focus(); } catch (e) { /* sin foco disponible */ }
    }

    function openPicker() {
      if (state.running) { flashChip(); return; }
      closePicker();
      picker = doc.createElement('div');
      picker.className = 'muse-flow-picker';
      picker.setAttribute('role', 'dialog');
      picker.setAttribute('aria-label', 'Rutinas Flow');
      var header = doc.createElement('header');
      header.appendChild(el(doc, 'span', 't', '\u26a1 Flow'));
      var closeBtn = el(doc, 'button', 'x', '\u00d7');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', 'Cerrar');
      closeBtn.addEventListener('click', closePicker);
      header.appendChild(closeBtn);
      picker.appendChild(header);
      var statusDiv = el(doc, 'div', 'muse-flow-status');
      statusDiv.innerHTML = statusLine();
      picker.appendChild(statusDiv);
      var list = el(doc, 'div', 'muse-flow-list');
      if (!routines.length) {
        list.appendChild(el(doc, 'div', 'muse-flow-status', 'Sin rutinas: revisa flows.json'));
      }
      var buttons = [];
      routines.forEach(function (r) {
        var b = doc.createElement('button');
        b.type = 'button';
        b.className = 'muse-flow-item';
        b.setAttribute('data-id', r.id);
        b.appendChild(el(doc, 'span', 'muse-flow-mono', r.monogram || (r.title || '?').slice(0, 2).toUpperCase()));
        var wrap = doc.createElement('span');
        var ti = el(doc, 'span', 'ti', r.title);
        if (r.needsTurn) ti.appendChild(el(doc, 'span', 'tag', 'turno'));
        var de = el(doc, 'span', 'de', r.description || '');
        de.style.display = 'block';
        wrap.appendChild(ti);
        wrap.appendChild(de);
        b.appendChild(wrap);
        b.addEventListener('click', function () { runRoutine(b.getAttribute('data-id')); });
        list.appendChild(b);
        buttons.push(b);
      });
      buttons.forEach(function (b, i) {
        b.addEventListener('keydown', function (e) {
          if (e.key === 'ArrowDown') { e.preventDefault(); var n = buttons[(i + 1) % buttons.length]; if (n) n.focus(); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); var p = buttons[(i - 1 + buttons.length) % buttons.length]; if (p) p.focus(); }
          else if (e.key === 'Escape') { e.preventDefault(); closePicker(); }
        });
      });
      picker.appendChild(list);
      picker.appendChild(el(doc, 'div', 'muse-flow-foot', 'Las rutinas se ejecutan en el chat. Todo queda en recibos y se puede deshacer. Rutinas propias en ~/.config/muse-desktop/flows.json'));
      picker.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); closePicker(); } });
      doc.body.appendChild(picker);
      positionPicker();
      var first = picker.querySelector('.muse-flow-item');
      if (first) first.focus();
    }

    function positionPicker() {
      if (!picker) return;
      var r = btn.getBoundingClientRect ? btn.getBoundingClientRect() : { left: 0, bottom: 0, top: 0 };
      picker.style.position = 'fixed';
      picker.style.left = Math.max(8, Math.min(r.left, win.innerWidth - 356)) + 'px';
      picker.style.bottom = Math.max(8, win.innerHeight - r.top + 8) + 'px';
    }

    function showChip(kind, html, actions) {
      hideChip();
      chip = doc.createElement('div');
      chip.className = 'muse-flow-chip' + (kind === 'error' ? ' err' : '');
      chip.setAttribute('role', 'status');
      // html is built by this file only (titles go through escapeHtml).
      var tx = el(doc, 'span', 'tx');
      tx.innerHTML = html;
      chip.appendChild(tx);
      (actions || []).forEach(function (a) {
        var b = doc.createElement('button');
        b.type = 'button';
        if (a.primary) b.className = 'go';
        b.textContent = a.label;
        b.addEventListener('click', a.onClick);
        chip.appendChild(b);
      });
      var x = doc.createElement('button');
      x.type = 'button';
      x.setAttribute('aria-label', 'Cerrar aviso');
      x.textContent = '\u00d7';
      x.addEventListener('click', hideChip);
      chip.appendChild(x);
      var composer = findComposer(doc);
      var row = composer ? closestButtonRow(composer) : null;
      if (row && row.parentElement) row.parentElement.insertBefore(chip, row);
      else { chip.style.position = 'fixed'; chip.style.left = '50%'; chip.style.transform = 'translateX(-50%)'; chip.style.bottom = '86px'; chip.style.width = 'min(640px, 92vw)'; chip.style.zIndex = '2147483647'; doc.body.appendChild(chip); }
    }

    function hideChip() {
      if (chip && chip.parentElement) chip.parentElement.removeChild(chip);
      chip = null;
    }

    function flashChip() {
      if (!chip) return;
      chip.classList.remove('flash');
      void chip.offsetWidth;
      chip.classList.add('flash');
    }

    function stopPolling() { if (state.poll) { clearInterval(state.poll); state.poll = null; } }

    function finishFlow(outcome) {
      var title = state.running ? state.running.title : 'Flow';
      var id = state.running ? state.running.id : null;
      stopPolling();
      state.running = null;
      state.seenStreaming = false;
      btn.classList.remove('is-running');
      var label = btn.querySelector('.muse-flow-label');
      if (label) label.textContent = 'Flow';
      if (outcome === 'done') {
        showChip('done', '<b>Flow terminado:</b> ' + escapeHtml(title) + '<br><span class="muted">Si algo cambió archivos, puedes deshacerlo.</span>', [
          { label: 'Deshacer', primary: true, onClick: function () { requestUndo(id, title); } },
        ]);
      }
    }

    function requestUndo(id, title) {
      var composer = findComposer(doc);
      if (!composer) { showChip('error', 'No encontré el cuadro de texto para pedir el deshacer.'); return; }
      if (!setComposerText(composer, undoRequestText(title), win)) { showChip('error', 'No pude escribir la petición de deshacer.'); return; }
      submitComposer(composer, doc, win);
      showChip('done', 'Petición de deshacer enviada — revisa el chat.');
    }

    function runRoutine(id) {
      var routine = null;
      routines.forEach(function (r) { if (r.id === id) routine = r; });
      if (!routine) return false;
      closePicker();
      var composer = findComposer(doc);
      if (!composer) { showChip('error', 'No encontré el cuadro de texto. Recarga la página y vuelve a intentar.'); return false; }
      if (!setComposerText(composer, buildRoutinePrompt(routine), win)) {
        showChip('error', 'No pude escribir en el cuadro de texto.');
        return false;
      }
      var res = submitComposer(composer, doc, win);
      if (!res.ok) { showChip('error', 'No pude enviar el mensaje.'); return false; }
      state.running = { id: routine.id, title: routine.title };
      state.seenStreaming = false;
      btn.classList.add('is-running');
      var label = btn.querySelector('.muse-flow-label');
      if (label) label.textContent = routine.title.length > 14 ? routine.title.slice(0, 14) + '…' : routine.title;
      showChip('running', '<b>Flow corriendo:</b> ' + escapeHtml(routine.title) + '<br><span class="muted">Muse está trabajando en el chat.</span>', [
        { label: 'Parar', onClick: function () { var s = findStopButton(doc); if (s) s.click(); } },
      ]);
      var waitedMs = 0;
      state.poll = setInterval(function () {
        if (!state.running) { stopPolling(); return; }
        waitedMs += 700;
        var stop = findStopButton(doc);
        if (stop) state.seenStreaming = true;
        else if (state.seenStreaming) { finishFlow('done'); return; }
        if (waitedMs > 10 * 60 * 1000) { stopPolling(); showChip('done', '<b>Flow:</b> ' + escapeHtml(routine.title) + ' — lleva más de 10 min; si terminó, deshaz desde el chat.'); state.running = null; btn.classList.remove('is-running'); if (label) label.textContent = 'Flow'; }
      }, 700);
      return true;
    }

    // ---------- attach menu (replaces the page's ghost "+" with an AutoClaw-style list) ----------
    var attachBtn = null;      // our pill (owns the menu)
    var attachMenu = null;     // the open list
    var pageAttach = null;     // Meta's original "+" (hidden, still functional)
    var fileInput = null;      // Meta's hidden <input type=file>
    var folderInput = null;    // our own <input webkitdirectory> for "Añadir carpeta"

    function closeAttachMenu() {
      if (attachMenu && attachMenu.parentElement) attachMenu.parentElement.removeChild(attachMenu);
      attachMenu = null;
      if (attachBtn) attachBtn.setAttribute('aria-expanded', 'false');
    }

    function positionAttachMenu() {
      if (!attachMenu || !attachBtn) return;
      var r = attachBtn.getBoundingClientRect ? attachBtn.getBoundingClientRect() : { left: 0, top: 0 };
      attachMenu.style.left = Math.max(8, Math.min(r.left, win.innerWidth - 308)) + 'px';
      attachMenu.style.bottom = Math.max(8, win.innerHeight - r.top + 8) + 'px';
    }

    function makeAttachItem(ico, title, desc, onClick, opts) {
      opts = opts || {};
      var b = doc.createElement('button');
      b.type = 'button';
      b.className = 'muse-attach-item';
      b.setAttribute('role', 'menuitem');
      if (opts.disabled) b.setAttribute('aria-disabled', 'true');
      var iw = el(doc, 'span', 'muse-attach-ico');
      iw.appendChild(svgIcon(doc, ico));
      b.appendChild(iw);
      var wrap = doc.createElement('span');
      wrap.appendChild(el(doc, 'span', 'ti', title));
      if (desc) wrap.appendChild(el(doc, 'span', 'de', desc));
      b.appendChild(wrap);
      if (opts.kbd) b.appendChild(el(doc, 'span', 'kbd', opts.kbd));
      b.addEventListener('click', function (e) {
        if (opts.disabled) { e.preventDefault(); return; }
        closeAttachMenu();
        onClick();
      });
      return b;
    }

    function openAttachMenu() {
      closeAttachMenu();
      closePicker();
      // Resolve lazily: the composer may have been re-rendered since install.
      pageAttach = findAttachButton(doc, findComposer(doc));
      fileInput = findFileInput(doc);
      attachMenu = doc.createElement('div');
      attachMenu.className = 'muse-attach-menu';
      attachMenu.setAttribute('role', 'menu');
      attachMenu.setAttribute('aria-label', 'A\u00f1adir al mensaje');
      attachMenu.style.position = 'fixed';
      attachMenu.style.zIndex = '2147483647';

      // 1) A\u00f1adir archivo adjunto \u2192 the page's own picker (GNOME via Electron). This is
      //    exactly what the original "+" did; we only route the click through the menu.
      attachMenu.appendChild(makeAttachItem('file', 'A\u00f1adir archivo adjunto', 'Im\u00e1genes, PDF, texto, c\u00f3digo\u2026', function () {
        var target = findFileInput(doc);
        if (target && target.click) { target.click(); return; }
        var fallback = findAttachButton(doc, findComposer(doc));
        if (fallback) fallback.click();
        else showChip('error', 'No encontr\u00e9 el selector de archivos de Muse.');
      }, { kbd: '' }));

      // 2) A\u00f1adir carpeta \u2192 our own webkitdirectory input; every file is handed to the
      //    page's input via DataTransfer so Meta's upload path sees them normally.
      attachMenu.appendChild(makeAttachItem('folder', 'A\u00f1adir carpeta', 'Todos los archivos de una carpeta, con subcarpetas', function () {
        try {
          if (!folderInput) {
            folderInput = doc.createElement('input');
            folderInput.type = 'file';
            folderInput.setAttribute('webkitdirectory', '');
            folderInput.setAttribute('multiple', '');
            folderInput.style.display = 'none';
            folderInput.addEventListener('change', function () {
              var files = Array.prototype.slice.call(folderInput.files || []);
              if (!files.length) return;
              var target = findFileInput(doc);
              if (!injectFiles(target, files, win)) showChip('error', 'No pude entregar la carpeta a Muse (' + files.length + ' archivos).');
              folderInput.value = '';
            });
            doc.body.appendChild(folderInput);
          }
          folderInput.click();
        } catch (e) { showChip('error', 'No pude abrir el selector de carpeta.'); }
      }));

      // 3) Pegar imagen del portapapeles \u2192 read the clipboard, hand any image to the page.
      attachMenu.appendChild(makeAttachItem('clipboard', 'Pegar desde el portapapeles', 'La imagen que copiaste, sin guardarla antes', function () {
        var nav = win.navigator || {};
        var read = nav.clipboard && nav.clipboard.read;
        if (!read) { showChip('error', 'El portapapeles no est\u00e1 disponible en este shell.'); return; }
        nav.clipboard.read().then(function (items) {
          var files = [];
          (items || []).forEach(function (it) {
            (it.types || []).forEach(function (t) {
              if (t.indexOf('image/') === 0) {
                try { files.push(it.getType(t)); } catch (e) { /* tipo no legible */ }
              }
            });
          });
          if (!files.length) { showChip('error', 'El portapapeles no tiene im\u00e1genes. Copia una y vuelve a intentar.'); return; }
          return Promise.all(files).then(function (resolved) {
            if (!injectFiles(findFileInput(doc), resolved, win)) showChip('error', 'No pude pegar la imagen en Muse.');
          });
        }).catch(function () { showChip('error', 'No pude leer el portapapeles (permiso denegado).'); });
      }, { kbd: '' }));

      attachMenu.appendChild(el(doc, 'div', 'muse-attach-sep'));

      // 4) Conectores \u2192 placeholder honesto: the shell has no connector bridge yet.
      attachMenu.appendChild(makeAttachItem('plug', 'Conectores', 'Pr\u00f3ximamente: Gmail, Drive, GitHub\u2026', function () {}, { disabled: true }));

      attachMenu.appendChild(el(doc, 'div', 'muse-attach-foot', 'Todo lo que a\u00f1adas se env\u00eda por el chat de Muse, como si lo adjuntaras con el + original.'));

      doc.body.appendChild(attachMenu);
      positionAttachMenu();
      attachBtn.setAttribute('aria-expanded', 'true');
      var first = attachMenu.querySelector('.muse-attach-item:not([aria-disabled="true"])');
      if (first) first.focus();
    }

    function installAttachMenu() {
      var composer = findComposer(doc);
      if (!composer) return false;
      pageAttach = findAttachButton(doc, composer);
      fileInput = findFileInput(doc);
      if (!pageAttach) return false;           // the page has no "+" (new layout): leave it alone
      if (attachBtn && attachBtn.isConnected) return true; // already in place
      if (pageAttach.getAttribute('data-muse-flow-hidden') !== '1') {
        // Hide, never remove: React still owns the node and its handlers.
        pageAttach.style.setProperty('display', 'none', 'important');
        pageAttach.setAttribute('data-muse-flow-hidden', '1');
        pageAttach.setAttribute('tabindex', '-1');
        pageAttach.setAttribute('aria-hidden', 'true');
      }
      attachBtn = doc.createElement('button');
      attachBtn.type = 'button';
      attachBtn.className = 'muse-attach-btn';
      attachBtn.setAttribute('aria-label', 'A\u00f1adir al mensaje');
      attachBtn.setAttribute('aria-haspopup', 'menu');
      attachBtn.setAttribute('aria-expanded', 'false');
      attachBtn.title = 'A\u00f1adir \u2014 archivos, carpeta o portapapeles';
      attachBtn.appendChild(svgIcon(doc, 'clip'));
      attachBtn.appendChild(svgIcon(doc, 'caret'));
      attachBtn.addEventListener('click', function (e) {
        e.preventDefault();
        if (attachMenu) { closeAttachMenu(); return; }
        openAttachMenu();
      });
      attachBtn.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown') { e.preventDefault(); if (!attachMenu) openAttachMenu(); }
        else if (e.key === 'Escape') { closeAttachMenu(); }
      });
      try {
        // Sit exactly where Meta's "+" was, so the layout does not shift.
        if (pageAttach.parentElement) pageAttach.parentElement.insertBefore(attachBtn, pageAttach.nextSibling);
        else return false;
      } catch (e) { attachBtn = null; return false; }
      return true;
    }

    doc.addEventListener('keydown', function (e) {
      if (!attachMenu) return;
      var items = Array.prototype.slice.call(attachMenu.querySelectorAll('.muse-attach-item'));
      var idx = items.indexOf(doc.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1) % items.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length].focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeAttachMenu(); if (attachBtn) attachBtn.focus(); }
    });
    doc.addEventListener('click', function (e) {
      if (!attachMenu) return;
      if (attachMenu.contains(e.target) || (attachBtn && attachBtn.contains(e.target))) return;
      closeAttachMenu();
    });
    win.addEventListener('resize', function () { if (attachMenu) positionAttachMenu(); });

    function attach() {
      installAttachMenu();
      var composer = findComposer(doc);
      state.composerFound = !!composer;
      if (!composer) { state.attached = false; return false; }
      if (btn.isConnected) { state.attached = true; return true; }
      var row = closestButtonRow(composer);
      if (!row) { state.attached = false; return false; }
      var mic = findMicButton(row);
      var send = findSendButton(row);
      // Never squeeze Flow between Meta's "+" and the textarea: when the
      // ghost "+" exists, Flow goes to the LEFT of the attach pill so the
      // row reads [Flow] [+]. Otherwise keep the old mic/send heuristic.
      var attachPill = attachBtn && attachBtn.isConnected ? attachBtn : null;
      try {
        if (attachPill && attachPill.parentElement) attachPill.parentElement.insertBefore(btn, attachPill);
        else if (mic && mic.parentElement) mic.parentElement.insertBefore(btn, mic.nextSibling);
        else if (send && send.parentElement) send.parentElement.insertBefore(btn, send);
        else row.appendChild(btn);
      } catch (e) { state.attached = false; return false; }
      state.attached = !!btn.isConnected;
      return state.attached;
    }

    btn.addEventListener('click', function () { if (state.running) { flashChip(); return; } openPicker(); });
    doc.addEventListener('click', function (e) {
      if (!picker) return;
      if (picker.contains(e.target) || btn.contains(e.target)) return;
      closePicker();
    });
    win.addEventListener('resize', function () { if (picker) positionPicker(); });

    var observer = null;
    try {
      observer = new win.MutationObserver(function () { attach(); });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
    } catch (e) { console.warn('[muse-flow] sin MutationObserver:', e); }
    attach();
    win.__museFlow = {
      destroy: function () {
        stopPolling();
        try { if (observer) observer.disconnect(); } catch (e) { /* noop */ }
      },
      status: function () {
        return { installed: true, attached: state.attached, composerFound: state.composerFound, running: state.running ? state.running.id : null, routines: routines.map(function (r) { return r.id; }), attachButton: !!(attachBtn && attachBtn.isConnected), pageAttachHidden: !!(pageAttach && pageAttach.getAttribute('data-muse-flow-hidden') === '1') };
      },
      open: openPicker,
      close: closePicker,
      run: runRoutine,
      openAttach: openAttachMenu,
      closeAttach: closeAttachMenu,
    };
    win.__museFlowInstalled = true;
    console.info('[muse-flow] instalado (' + routines.length + ' rutinas, adjunto: ' + state.attached + ')');
    return win.__museFlow;
  }

  var api = {
    validateFlows: validateFlows,
    mergeRoutines: mergeRoutines,
    buildRoutinePrompt: buildRoutinePrompt,
    formatRemaining: formatRemaining,
    undoRequestText: undoRequestText,
    findComposer: findComposer,
    findMicButton: findMicButton,
    findSendButton: findSendButton,
    findStopButton: findStopButton,
    isFlowOwned: isFlowOwned,
    findAttachButton: findAttachButton,
    findFileInput: findFileInput,
    injectFiles: injectFiles,
    setComposerText: setComposerText,
    submitComposer: submitComposer,
    closestButtonRow: closestButtonRow,
    installFlowUI: installFlowUI,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined' && window.__MUSE_FLOW_CONFIG__) {
    try { installFlowUI(window.__MUSE_FLOW_CONFIG__); } catch (e) { console.warn('[muse-flow] install failed', e); }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
