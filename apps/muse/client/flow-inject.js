'use strict';

// Flow for the Muse desktop shell (lAInux).
//
// Injected by main.js into the muse.ai page (executeJavaScript, main world).
// Not a fork: the page's own composer + send button do the work.
//
// What the user sees: ONE pill in the composer (the attach pill, clip icon)
// whose menu lists the sources (file / folder / clipboard) and, at the end,
// "Conectores >" and "Rutinas Flow >". Each ">" opens a second list to the
// side of the first one. There is no separate Flow button in the row any more.
//
// Everything a routine does goes through the chat, so approvals, receipts and
// the undo log apply exactly as if the user had typed the prompt himself.
// A routine never widens a grant and never touches flow.json/turn.json.
//
// Routines are data, not code: they come from the profile's flows.json and
// the in-menu editor edits them through the local broker (flow.list /
// flow.save). The injected UI only ever renders titles/descriptions with
// textContent; nothing from the data reaches innerHTML unescaped.
//
// Palette: Muse's own blacks and greys. No accent colour anywhere except the
// red of an error. If anything here fails, it fails closed: the UI simply
// does not appear and the page works exactly as before.
// Diagnostics: window.__museFlow.status() in DevTools.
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

  // Normalise one routine coming from the editor form or the broker.
  // Returns { ok, routine?, errors? }. Trims strings and derives the
  // monogram from the title when it is left empty.
  function normalizeRoutine(input) {
    if (!isObject(input)) return { ok: false, errors: ['la rutina no es un objeto'] };
    var str = function (v) { return typeof v === 'string' ? v.trim() : ''; };
    var routine = {
      id: str(input.id),
      monogram: str(input.monogram).slice(0, 3).toUpperCase(),
      title: str(input.title),
      description: str(input.description),
      prompt: str(input.prompt),
      needsTurn: input.needsTurn === true,
    };
    // Sin id explícito se deriva del título: cualquier caller (el editor, el
    // daemon o un JSON a mano) obtiene una rutina válida sin inventar ids.
    routine.id = slugify(routine.id) || slugify(routine.title);
    if (!routine.monogram) routine.monogram = routine.title.slice(0, 2).toUpperCase();
    var v = validateFlows({ routines: [routine] });
    if (!v.ok) return { ok: false, errors: v.errors };
    return { ok: true, routine: routine };
  }

  function slugify(text) {
    return String(text || '').toLowerCase().trim()
      .replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '');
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

  function isFlowOwnedButton(b) {
    var cls = (b && b.className) || '';
    return isFlowOwned(b) || (typeof cls === 'string' && cls.indexOf('muse-attach-btn') !== -1);
  }

  function isHiddenByFlow(b) {
    return !!(b && b.getAttribute && b.getAttribute('data-muse-flow-hidden') === '1');
  }

  function findSendButton(row) {
    if (!row) return null;
    var buttons = row.querySelectorAll('button');
    // An explicit "Enviar"/"Send" label wins over everything. Only then fall
    // back to type=submit: a <button> without a type attribute reports
    // "submit" by default, so the page's own "+" (hidden by us) or any other
    // untyped button earlier in the row would otherwise be clicked instead of
    // send — a routine would write its prompt and open the file picker.
    // Seen live in a mock composer whose "+" had no type.
    for (var i = 0; i < buttons.length; i++) {
      if (/enviar|send|submit/.test(buttonLabel(buttons[i]))) return buttons[i];
    }
    for (var j = 0; j < buttons.length; j++) {
      if (isFlowOwnedButton(buttons[j]) || isHiddenByFlow(buttons[j])) continue;
      if (buttons[j].getAttribute && buttons[j].getAttribute('type') === 'submit') return buttons[j];
    }
    for (var k = buttons.length - 1; k >= 0; k--) {
      if (isFlowOwnedButton(buttons[k]) || isHiddenByFlow(buttons[k])) continue;
      return buttons[k];
    }
    return null;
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

  // ----- folder upload: many small files travel as zip blocks -----
  // Above FOLDER_ZIP_THRESHOLD files, a folder is packed into STORE zips (no
  // compression, CRC-32 checked by every unzip tool) of at most BLOCK_LIMIT
  // bytes each, so one drop does not hand Muse a list of 100 loose files.
  var FOLDER_ZIP_THRESHOLD = 10;
  var BLOCK_LIMIT = 24000000; // bytes; under the 25 MB per-file ceiling

  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  // entries: [{ name, data: Uint8Array }] -> Blob (application/zip, STORE).
  function buildStoredZip(entries) {
    var enc = new TextEncoder();
    var parts = [], central = [], offset = 0;
    entries.forEach(function (e) {
      var nameBytes = enc.encode(e.name);
      var size = e.data.length;
      var crc = crc32(e.data);
      var lh = new Uint8Array(30 + nameBytes.length);
      var dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0x0800, true);
      dv.setUint16(8, 0, true); dv.setUint16(10, 0, true); dv.setUint16(12, 0x21, true);
      dv.setUint32(14, crc, true); dv.setUint32(18, size, true); dv.setUint32(22, size, true);
      dv.setUint16(26, nameBytes.length, true); dv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);
      parts.push(lh, e.data);
      var ch = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true); cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x21, true); cv.setUint32(16, crc, true); cv.setUint32(20, size, true);
      cv.setUint32(24, size, true); cv.setUint16(28, nameBytes.length, true); cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true); cv.setUint16(34, 0, true); cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true); cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      central.push(ch);
      offset += lh.length + size;
    });
    var cdSize = 0;
    central.forEach(function (c) { cdSize += c.length; });
    var end = new Uint8Array(22);
    var ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true); ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true); ev.setUint16(20, 0, true);
    return new Blob(parts.concat(central, [end]), { type: 'application/zip' });
  }

  // Greedy split of files into batches whose estimated zip size stays <= limit.
  // A file larger than the limit travels alone (it cannot be split here).
  function planFolderBatches(files, limit) {
    var batches = [], cur = [], curCost = 0;
    files.forEach(function (f) {
      var name = f.webkitRelativePath || f.name || 'archivo';
      var item = { file: f, name: name, size: f.size || 0 };
      var cost = item.size + name.length * 2 + 100;
      if (cur.length && curCost + cost > limit) { batches.push(cur); cur = []; curCost = 0; }
      cur.push(item);
      curCost += cost;
    });
    if (cur.length) batches.push(cur);
    return batches;
  }

  // done(parts, note): parts are Files to hand to the page's input.
  function prepareFolderUpload(files, win, done) {
    if (files.length <= FOLDER_ZIP_THRESHOLD) return done(files, null);
    var batches = planFolderBatches(files, BLOCK_LIMIT);
    var total = batches.length;
    var FileCtor = win.File || File;
    var ready = batches.map(function (batch, i) {
      if (batch.length === 1 && batch[0].size > BLOCK_LIMIT) return Promise.resolve(batch[0].file);
      return Promise.all(batch.map(function (it) {
        return it.file.arrayBuffer().then(function (buf) { return { name: it.name, data: new Uint8Array(buf) }; });
      })).then(function (entries) {
        return new FileCtor([buildStoredZip(entries)], 'carpeta-' + (i + 1) + '-de-' + total + '.zip', { type: 'application/zip' });
      });
    });
    Promise.all(ready).then(function (parts) {
      done(parts, 'Carpeta: ' + files.length + ' archivos en ' + total + ' zip' + (total === 1 ? '' : 's') + ' de hasta 24 MB.');
    }).catch(function () {
      done([], null);
    });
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

  // ---------- CSS: Muse's palette (blacks and greys), no accent colour ----------
  // Tokens mirror the muse.ai composer: #000000 page, #000000 surface,
  // rgba(255,255,255,.08) hover, rgba(255,255,255,.12) border, #ffffff text, rgba(242,247,255,.7) muted.
  var CSS = [
    // The one pill in the composer row (replaces the page's ghost "+").
    '.muse-attach-btn{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:1px solid rgba(255,255,255,.12);border-radius:999px;background:rgba(255,255,255,.05);color:#e6e6ea;cursor:pointer;flex:0 0 auto;position:relative;transition:background .15s ease,border-color .15s ease}',
    '.muse-attach-btn:hover,.muse-attach-btn:focus-visible{background:rgba(255,255,255,.11);border-color:rgba(255,255,255,.22)}',
    '.muse-attach-btn:focus-visible{outline:2px solid rgba(255,255,255,.55);outline-offset:2px}',
    '.muse-attach-btn[aria-expanded="true"]{background:rgba(255,255,255,.13);border-color:rgba(255,255,255,.26)}',
    '.muse-attach-btn svg{width:16px;height:16px;display:block}',
    '.muse-attach-btn .muse-attach-caret{position:absolute;right:4px;bottom:4px;width:8px;height:8px;margin:0;opacity:.6;pointer-events:none}',
    // When no "+" exists on the page (new layout) Flow still needs an entry
    // point: the same pill, same style, sitting before the mic / send button.
    '.muse-attach-btn.is-own-slot{margin-right:6px}',
    // Primary menu and sub-menus share one surface.
    '.muse-menu{position:absolute;z-index:2147483647;width:300px;max-width:92vw;background:#383838cc;border:1px solid rgba(255,255,255,.14);border-radius:14px;box-shadow:0 8px 40px rgba(0,0,0,.12);backdrop-filter:blur(24px) saturate(180%);-webkit-backdrop-filter:blur(24px) saturate(180%);color:#ffffff;font:14px/1.45 Optimistic,system-ui,sans-serif;overflow-x:hidden;overflow-y:auto;max-height:min(70vh,520px);padding:6px;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.28) transparent}',
    // Long sub-panes scroll: keep the scrollbar on the dark surface (Chromium
    // otherwise draws a light default one, seen live in a short window).
    '.muse-menu::-webkit-scrollbar{width:8px}',
    '.muse-menu::-webkit-scrollbar-thumb{background:rgba(255,255,255,.22);border-radius:8px}',
    '.muse-menu::-webkit-scrollbar-track{background:transparent}',
    '.muse-menu.is-sub{width:320px}',
    '.muse-menu.is-editor{width:360px}',
    '.muse-menu-item{display:flex;align-items:center;gap:11px;width:100%;text-align:left;background:none;border:0;border-radius:10px;padding:9px 10px;cursor:pointer;color:#ffffff}',
    '.muse-menu-item:hover,.muse-menu-item:focus-visible{background:rgba(255,255,255,.08);outline:none}',
    '.muse-menu-item:focus-visible{box-shadow:inset 0 0 0 2px rgba(255,255,255,.55)}',
    '.muse-menu-item[aria-disabled="true"]{opacity:.45;cursor:default}',
    '.muse-menu-item[aria-disabled="true"]:hover{background:none}',
    '.muse-menu-ico{flex:0 0 30px;width:30px;height:30px;border-radius:8px;background:rgba(255,255,255,.07);display:flex;align-items:center;justify-content:center;color:#e6e6ea}',
    '.muse-menu-ico svg{width:15px;height:15px}',
    '.muse-menu-item .ti{font-weight:600;font-size:14px;display:block}',
    // Texto de lectura pequeño: un escalón por encima del muted de Muse (.53),
    // porque el panel es más claro que el fondo de la app y la letra es chica.
    '.muse-menu-item .de{color:rgba(242,247,255,.7);font-size:12.5px;margin-top:1px;display:block}',
    '.muse-menu-item .chev{margin-left:auto;flex:0 0 auto;width:14px;height:14px;color:rgba(242,247,255,.7)}',
    '.muse-menu-item .chev svg{width:14px;height:14px;display:block}',
    '.muse-menu-item .kbd{margin-left:auto;font:600 10.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:rgba(242,247,255,.7);background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.14);border-radius:6px;padding:3px 6px}',
    '.muse-menu-sep{height:1px;background:rgba(255,255,255,.06);margin:6px 4px}',
    '.muse-menu-head{display:flex;align-items:center;gap:8px;padding:10px 10px 6px}',
    '.muse-menu-head .back{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border:0;border-radius:7px;background:none;color:rgba(242,247,255,.7);cursor:pointer;padding:0}',
    '.muse-menu-head .back:hover{background:rgba(255,255,255,.08);color:#ffffff}',
    '.muse-menu-head .back svg{width:14px;height:14px;display:block}',
    '.muse-menu-head .t{font-weight:700;font-size:13.5px}',
    '.muse-menu-head .x{margin-left:auto;background:none;border:0;color:rgba(242,247,255,.7);font-size:18px;line-height:1;cursor:pointer;padding:2px 6px;border-radius:8px}',
    '.muse-menu-head .x:hover{color:#ffffff;background:rgba(255,255,255,.06)}',
    '.muse-menu-status{padding:0 10px 8px;color:rgba(242,247,255,.7);font-size:12px}',
    '.muse-menu-status b{color:#ffffff;font-weight:600}',
    '.muse-menu-foot{padding:8px 12px 8px;color:rgba(242,247,255,.7);font-size:11.5px;border-top:1px solid rgba(255,255,255,.06);margin:6px -6px -6px}',
    '.muse-menu-empty{padding:10px 12px;color:rgba(242,247,255,.7);font-size:12.5px}',
    // Routine monogram: neutral tile, no colour.
    '.muse-menu-item .mono{flex:0 0 30px;width:30px;height:30px;border-radius:8px;background:rgba(255,255,255,.08);color:#ffffff;display:flex;align-items:center;justify-content:center;font:700 11px/1 Optimistic,system-ui,sans-serif}',
    '.muse-menu-item .tag{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:999px;border:1px solid rgba(255,255,255,.14);color:rgba(242,247,255,.7);font-size:10.5px;font-weight:600;vertical-align:1px}',
    '.muse-menu-item.is-running .ti::after{content:" · corriendo";color:rgba(242,247,255,.7);font-weight:500}',
    // Editor (inside the menu): tiny form, same surface.
    '.muse-editor{padding:6px 10px 10px}',
    '.muse-editor label{display:block;margin:8px 0 4px;color:rgba(242,247,255,.7);font-size:11.5px;font-weight:600;letter-spacing:.02em}',
    '.muse-editor input[type=text],.muse-editor textarea{width:100%;box-sizing:border-box;background:#2b2b2b;border:1px solid rgba(255,255,255,.12);border-radius:9px;color:#ffffff;font:13px/1.4 Optimistic,system-ui,sans-serif;padding:8px 10px;outline:none;resize:vertical}',
    '.muse-editor input[type=text]:focus,.muse-editor textarea:focus{border-color:rgba(255,255,255,.4)}',
    '.muse-editor textarea{min-height:92px}',
    '.muse-editor .row{display:flex;align-items:center;gap:8px;margin-top:10px}',
    '.muse-editor .chk{display:inline-flex;align-items:center;gap:7px;color:#ffffff;font-size:12.5px;cursor:pointer}',
    '.muse-editor .chk input{width:14px;height:14px;accent-color:#ffffff}',
    '.muse-editor .err{color:#ff6b6b;font-size:12px;margin-top:8px;white-space:pre-wrap}',
    '.muse-editor .hint{color:rgba(242,247,255,.7);font-size:11.5px;margin-top:6px}',
    '.muse-btn{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;border-radius:999px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#ffffff;font:600 12.5px/1 Optimistic,system-ui,sans-serif;cursor:pointer}',
    '.muse-btn:hover{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.16)}',
    '.muse-btn:focus-visible{outline:2px solid rgba(255,255,255,.55);outline-offset:2px}',
    '.muse-btn.primary{background:#ffffff;color:#000000;border-color:#ffffff}',
    '.muse-btn.primary:hover{background:#ffffff}',
    '.muse-btn.danger{color:#ff6b6b;border-color:rgba(255,107,107,.35)}',
    '.muse-btn.danger:hover{background:rgba(255,107,107,.08)}',
    '.muse-btn.icon{width:32px;padding:0;color:rgba(242,247,255,.7)}',
    '.muse-btn.icon:hover{color:#ffffff}',
    '.muse-editor .actions{display:flex;gap:8px;margin-top:12px}',
    '.muse-editor .actions .spacer{flex:1}',
    // Status bubble above the composer while a flow runs.
    //
    // It used to be a full-width bar inserted into the composer's flow, with a
    // 3px white left border — which read as a white-edged banner, not as ours.
    // Now it is a small badge: floating, right-aligned (over the corner where
    // the send button and the cursor are), intrinsic width, hairline border,
    // and it drops in with the same cubic-bezier the switch uses.
    '.muse-flow-chip{position:fixed;z-index:2147483647;display:inline-flex;align-items:center;gap:8px;max-width:min(420px,78vw);width:max-content;background:#383838f2;border:1px solid rgba(255,255,255,.10);border-radius:999px;color:#ffffff;font:13px/1.35 Optimistic,system-ui,sans-serif;padding:7px 8px 7px 12px;box-shadow:0 10px 28px rgba(0,0,0,.38),0 1px 0 rgba(255,255,255,.04) inset;backdrop-filter:blur(24px) saturate(180%);-webkit-backdrop-filter:blur(24px) saturate(180%);animation:muse-flow-pop .22s cubic-bezier(.32,.72,0,1)}',
    '.muse-flow-chip .tx{min-width:0;overflow-wrap:anywhere}',
    '.muse-flow-chip .muted{color:rgba(242,247,255,.7);font-size:12px}',
    '.muse-flow-chip button{flex:0 0 auto;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);color:#ffffff;border-radius:999px;padding:5px 10px;font:600 12px/1 Optimistic,system-ui,sans-serif;cursor:pointer}',
    '.muse-flow-chip button:hover{background:rgba(255,255,255,.16)}',
    '.muse-flow-chip button.go{background:#ffffff;color:#000000;border-color:#ffffff}',
    // The dismiss control is a bare glyph, not another pill: at 18px it stops
    // competing with the message and keeps the badge narrow.
    '.muse-flow-chip button.close{width:18px;height:18px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:rgba(242,247,255,.6);font-size:14px;line-height:1}',
    '.muse-flow-chip button.close:hover{background:rgba(255,255,255,.12);color:#ffffff}',
    '.muse-flow-chip.err{border-color:rgba(255,107,107,.42)}',
    '.muse-flow-chip.err .tx{color:#ffc9c9}',
    '.muse-flow-chip.flash{animation:muse-flow-flash .5s ease 2}',
    '@keyframes muse-flow-pop{from{opacity:0;transform:translateY(6px) scale(.96)}to{opacity:1;transform:translateY(0) scale(1)}}',
    '@keyframes muse-flow-flash{50%{box-shadow:0 0 0 3px rgba(255,255,255,.18),0 10px 28px rgba(0,0,0,.38)}}',
    '@media (prefers-reduced-motion:reduce){.muse-flow-chip{animation:none}}',
    // ---- Connectors pane -------------------------------------------------
    // A connector row is the same anatomy as a menu item but it is not a
    // button: the row explains, the trailing control acts.
    '.muse-conn{display:flex;align-items:center;gap:11px;padding:10px;border-radius:10px}',
    '.muse-conn:hover{background:rgba(255,255,255,.05)}',
    '.muse-conn .muse-conn-ico{flex:0 0 30px;width:30px;height:30px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.08);color:#ffffff;overflow:hidden}',
    '.muse-conn .muse-conn-ico svg{width:17px;height:17px;display:block}',
    '.muse-conn .muse-conn-txt{flex:1;min-width:0}',
    '.muse-conn .ti{font-weight:600;font-size:14px;display:flex;align-items:center;gap:6px}',
    '.muse-conn .de{color:rgba(242,247,255,.7);font-size:12.5px;margin-top:1px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    // A live dot: white when the hub answered, hollow when it did not. No
    // green: the page has no accent colour and neither does this menu.
    '.muse-dot{flex:0 0 6px;width:6px;height:6px;border-radius:999px;background:#ffffff}',
    '.muse-dot.off{background:transparent;box-shadow:inset 0 0 0 1.5px rgba(242,247,255,.45)}',
    '.muse-dot.err{background:#ff6b6b}',
    // ---- iOS-style switch ------------------------------------------------
    // 40x24 track, 20px knob, 2px travel. `role=switch` + aria-checked carry
    // the state for the keyboard and for screen readers; the visual state is
    // driven by [aria-checked] so the DOM has one source of truth.
    '.muse-switch{position:relative;flex:0 0 auto;width:40px;height:24px;padding:0;border:0;border-radius:999px;background:rgba(120,120,128,.4);cursor:pointer;transition:background .22s cubic-bezier(.4,0,.2,1);-webkit-tap-highlight-color:transparent}',
    '.muse-switch:hover{background:rgba(120,120,128,.52)}',
    '.muse-switch:focus-visible{outline:2px solid rgba(255,255,255,.55);outline-offset:2px}',
    '.muse-switch .knob{position:absolute;top:2px;left:2px;width:20px;height:20px;border-radius:999px;background:#ffffff;box-shadow:0 2px 4px rgba(0,0,0,.28);transition:transform .22s cubic-bezier(.4,0,.2,1),width .16s cubic-bezier(.4,0,.2,1)}',
    '.muse-switch[aria-checked="true"]{background:#ffffff}',
    '.muse-switch[aria-checked="true"] .knob{transform:translateX(16px);background:#181819}',
    // The knob stretches while pressed, exactly like the iOS control.
    '.muse-switch:active .knob{width:24px}',
    '.muse-switch[aria-checked="true"]:active .knob{transform:translateX(12px)}',
    '.muse-switch[aria-disabled="true"]{opacity:.45;cursor:default}',
    '.muse-switch[aria-busy="true"]{opacity:.7}',
    '.muse-switch-note{color:rgba(242,247,255,.7);font-size:11.5px;line-height:1.4;margin:2px 10px 8px}',
    '.muse-switch-note.warn{color:#ffb3b3}',
    '.muse-conn-actions{display:flex;gap:8px;padding:2px 10px 8px}',
    '.muse-menu-empty{color:rgba(242,247,255,.7);font-size:12.5px;line-height:1.5;padding:10px}',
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
    chevRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
    chevLeft: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5z"/><path d="M14 2v6h6"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    clipboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/></svg>',
    plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/></svg>',
    bolt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    reset: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>',
    // IsyMCP: a hub-and-spoke mark, drawn here so the connector needs no asset
    // and inherits currentColor like every other icon in this menu.
    isymcp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.1"/><path d="M12 8.9V4.4"/><path d="M12 15.1v4.5"/><path d="M9.3 10.4L5.4 8.2"/><path d="M14.7 13.6l3.9 2.2"/><circle cx="12" cy="3.2" r="1.3"/><circle cx="12" cy="20.8" r="1.3"/><circle cx="4.2" cy="7.6" r="1.3"/><circle cx="19.8" cy="16.4" r="1.3"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>',
  };
  function svgIcon(doc, name, cls) {
    var wrap = doc.createElement('span');
    wrap.setAttribute('aria-hidden', 'true');
    if (cls) wrap.className = cls;
    wrap.innerHTML = ICONS[name] || '';
    return wrap;
  }

  // ---------- UI (browser only) ----------
  // One pill in the composer row; its menu is a stack of panes rendered as a
  // function of state: main -> routines -> editor (and main -> connectors).
  // Only the top pane lives in the DOM at any time. Going "back" re-renders
  // the parent pane, so no pane ever holds stale DOM.
  function installFlowUI(config) {
    var doc = global.document;
    var win = global;
    if (!doc || !win) return null;
    if (win.__museFlowInstalled) return win.__museFlow || null;
    // main.js serialises config to the page, so a function-valued broker never
    // arrives; the preload exposes the same { list, save, flowOn, flowOff } on
    // the page window. El preload (contextBridge) es el canal real de la GUI y
    // manda sobre cualquier broker que llegue por config (eso sólo lo usan los
    // tests).
    var broker = win.__museFlowBrokerIPC__ || config.broker || null; // { list(), save(), flowOn(), flowOff() }
    var status = config.status || {};
    var state = { running: null, attached: false, composerFound: false, seenStreaming: false, poll: null, pane: null, routines: [], routinesSource: null, flowBusy: false };
    // The switch is 2 h by default: long enough for a working session, short
    // enough that an unattended machine does not stay open forever.
    var SWITCH_MINUTES = 120;
    var connectors = config.connectors || {};
    var routines = [];

    // ----- routines data (profile flows.json via the broker) -----
    function setRoutines(out) {
      var list = out && Array.isArray(out.routines) ? out.routines : [];
      var v = validateFlows({ routines: list });
      if (!v.ok) console.warn('[muse-flow] rutinas inv\u00e1lidas, se usan solo las v\u00e1lidas:', v.errors);
      routines = v.ok ? list : list.filter(function (r) { return r && r.id && r.title && r.prompt; });
      state.routines = routines.map(function (r) { return r.id; });
      state.routinesSource = out && out.source;
      if (state.pane === 'routines') renderPane('routines');
      if (state.pane === 'editor') renderPane('routines');
    }

    function loadRoutines(cb) {
      var done = function (out) { setRoutines(out); if (cb) cb(routines); };
      var fallback = function () { setRoutines({ routines: config.customs || config.builtIns || [], source: 'config' }); if (cb) cb(routines); };
      if (broker && typeof broker.list === 'function') {
        try {
          var res = broker.list();
          if (res && typeof res.then === 'function') { res.then(done).catch(function () { fallback(); }); return; }
          done(res || null);
          return;
        } catch (e) { /* fall through */ }
      }
      fallback();
    }

    function saveRoutines(next, cb) {
      var v = validateFlows({ routines: next });
      if (!v.ok) { if (cb) cb({ ok: false, errors: v.errors }); return; }
      var applied = function (out) {
        if (out && out.ok === false) { if (cb) cb(out); return; }
        setRoutines({ routines: next, source: 'profile' });
        if (cb) cb({ ok: true, routines: next });
      };
      if (broker && typeof broker.save === 'function') {
        try {
          var res = broker.save(next);
          if (res && typeof res.then === 'function') { res.then(applied).catch(function () { cb({ ok: false, errors: ['broker ca\u00eddo'] }); }); return; }
          applied(res || null);
          return;
        } catch (e) { /* fall through */ }
      }
      cb({ ok: false, errors: ['sin broker: no se pueden guardar las rutinas'] });
    }

    var style = doc.createElement('style');
    style.setAttribute('data-muse-flow', '1');
    style.textContent = CSS;
    doc.head.appendChild(style);

    var attachBtn = null;      // our pill (owns the whole menu)
    var paneNode = null;       // the pane currently in the DOM
    var chip = null;
    var pageAttach = null;     // Meta's original "+" (hidden, still functional)
    var folderInput = null;    // our own <input webkitdirectory> for "A\u00f1adir carpeta"
    var editorDraft = null;    // routine being edited (or {} for a new one)
    var editorErrors = null;

    // ----- pane plumbing -----
    function closePane() {
      if (paneNode && paneNode.parentElement) paneNode.parentElement.removeChild(paneNode);
      paneNode = null;
      state.pane = null;
      if (attachBtn) attachBtn.setAttribute('aria-expanded', 'false');
      try { if (attachBtn) attachBtn.focus(); } catch (e) { /* sin foco */ }
    }

    function renderPane(kind) {
      if (paneNode && paneNode.parentElement) paneNode.parentElement.removeChild(paneNode);
      state.pane = kind;
      var node = kind === 'main' ? buildMainMenu()
        : kind === 'routines' ? buildRoutinesPane()
        : kind === 'editor' ? buildEditorPane()
        : kind === 'connectors' ? buildConnectorsPane()
        : null;
      if (!node) { closePane(); return; }
      paneNode = node;
      if (kind === 'main') attachBtn.setAttribute('aria-expanded', 'true');
      doc.body.appendChild(node);
      positionPane();
      var focusable = node.querySelector('.muse-menu-item:not([aria-disabled="true"]), .muse-menu-head .back, .muse-editor input[type=text], .muse-editor textarea');
      if (focusable) focusable.focus();
    }

    function positionPane() {
      if (!attachBtn || !paneNode) return;
      var r = attachBtn.getBoundingClientRect ? attachBtn.getBoundingClientRect() : { left: 0, top: 0 };
      paneNode.style.position = 'fixed';
      paneNode.style.zIndex = '2147483647';
      var w = paneNode.offsetWidth || 300;
      paneNode.style.left = Math.max(8, Math.min(r.left, win.innerWidth - w - 8)) + 'px';
      // El panel crece hacia arriba (anclado por bottom). Nunca puede pasarse
      // del borde superior: el alto disponible es lo que hay entre el borde y
      // el pill, menos 16 px de aire. Así las subpestañas largas hacen scroll
      // dentro de la ventana en vez de salirse por arriba.
      var bottomGap = Math.max(8, win.innerHeight - r.top + 8);
      var available = win.innerHeight - bottomGap - 16;
      if (available > 120) {
        paneNode.style.maxHeight = Math.min(available, Math.round(win.innerHeight * 0.7)) + 'px';
      }
      paneNode.style.bottom = bottomGap + 'px';
    }

    function makeItem(ico, title, desc, onClick, opts) {
      opts = opts || {};
      var b = doc.createElement('button');
      b.type = 'button';
      b.className = 'muse-menu-item' + (opts.running ? ' is-running' : '');
      b.setAttribute('role', 'menuitem');
      if (opts.disabled) b.setAttribute('aria-disabled', 'true');
      if (opts.mono) b.appendChild(el(doc, 'span', 'mono', opts.mono));
      else {
        var iw = el(doc, 'span', 'muse-menu-ico');
        iw.appendChild(svgIcon(doc, ico));
        b.appendChild(iw);
      }
      var wrap = doc.createElement('span');
      wrap.appendChild(el(doc, 'span', 'ti', title));
      if (desc) wrap.appendChild(el(doc, 'span', 'de', desc));
      if (opts.tag) wrap.appendChild(el(doc, 'span', 'tag', opts.tag));
      b.appendChild(wrap);
      if (opts.chev) b.appendChild(svgIcon(doc, 'chevRight', 'chev'));
      b.addEventListener('click', function (e) {
        if (opts.disabled) { e.preventDefault(); return; }
        if (opts.chev) { e.preventDefault(); opts.chev(); return; }
        closePane();
        onClick();
      });
      return b;
    }

    function makeHead(title, back) {
      var head = doc.createElement('div');
      head.className = 'muse-menu-head';
      if (back) {
        var backBtn = el(doc, 'button', 'back');
        backBtn.type = 'button';
        backBtn.setAttribute('aria-label', 'Volver');
        backBtn.appendChild(svgIcon(doc, 'chevLeft'));
        backBtn.addEventListener('click', back);
        head.appendChild(backBtn);
      }
      head.appendChild(el(doc, 'span', 't', title));
      var x = el(doc, 'button', 'x', '\u00d7');
      x.type = 'button';
      x.setAttribute('aria-label', 'Cerrar');
      x.addEventListener('click', closePane);
      head.appendChild(x);
      return head;
    }

    function statusLine() {
      var parts = [];
      var turn = status.turn || {};
      parts.push(turn.active ? 'Turno: <b>activo \u00b7 ' + formatRemaining(turn.remainingMs) + '</b>' : 'Turno: apagado');
      var fl = status.flow || {};
      parts.push(fl.active ? 'Flow daemon: <b>activo (' + (fl.scope || 'write') + ') \u00b7 ' + formatRemaining(fl.remainingMs) + '</b>' : 'Flow daemon: apagado');
      return parts.join(' &nbsp;\u00b7&nbsp; ');
    }

    // ----- main menu -----
    function buildMainMenu() {
      var menu = doc.createElement('div');
      menu.className = 'muse-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', 'A\u00f1adir al mensaje');
      menu.appendChild(makeItem('file', 'A\u00f1adir archivo adjunto', 'Im\u00e1genes, PDF, texto, c\u00f3digo\u2026', function () {
        var target = findFileInput(doc);
        if (target && target.click) { target.click(); return; }
        var fallback = findAttachButton(doc, findComposer(doc));
        if (fallback) fallback.click();
        else showChip('error', 'No encontr\u00e9 el selector de archivos de Muse.');
      }));
      menu.appendChild(makeItem('folder', 'A\u00f1adir carpeta', 'Todos los archivos de una carpeta, con subcarpetas', function () {
        try {
          if (!folderInput) {
            folderInput = doc.createElement('input');
            folderInput.type = 'file';
            folderInput.setAttribute('webkitdirectory', '');
            folderInput.setAttribute('multiple', '');
            folderInput.style.display = 'none';
            folderInput.addEventListener('change', function () {
              var files = Array.prototype.slice.call(folderInput.files || []);
              folderInput.value = '';
              if (!files.length) return;
              var target = findFileInput(doc);
              prepareFolderUpload(files, win, function (parts, note) {
                if (!parts.length || !injectFiles(target, parts, win)) {
                  showChip('error', 'No pude entregar la carpeta a Muse (' + files.length + ' archivos).');
                } else if (note) {
                  showChip('done', note);
                }
              });
            });
            doc.body.appendChild(folderInput);
          }
          folderInput.click();
        } catch (e) { showChip('error', 'No pude abrir el selector de carpeta.'); }
      }));
      menu.appendChild(makeItem('clipboard', 'Pegar desde el portapapeles', 'La imagen que copiaste, sin guardarla antes', function () {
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
      }));
      menu.appendChild(el(doc, 'div', 'muse-menu-sep'));
      menu.appendChild(makeItem('plug', 'Conectores', connectorHint(), function () {}, { chev: function () { renderPane('connectors'); } }));
      var runningTitle = state.running ? state.running.title : null;
      menu.appendChild(makeItem('bolt', 'Rutinas Flow', runningTitle ? runningTitle + ' \u00b7 corriendo' : 'Prompts de un toque, editables', function () {}, { chev: function () { renderPane('routines'); }, running: !!state.running }));
      menu.appendChild(el(doc, 'div', 'muse-menu-foot', 'Todo lo que a\u00f1ades o ejecutas pasa por el chat de Muse, como si lo escribieras t\u00fa.'));
      return menu;
    }

    // ----- Conectores pane: IsyMCP is a real connector, the rest is honest ----
    // Muse's own screen is a server-side marketplace with no custom-MCP path
    // (docs/PROTOCOL.md §9), so Gmail/Drive/GitHub cannot be wired from this
    // shell. IsyMCP can: the node declares it as device commands and the hub
    // runs the tool. The switch is the operator's, never the page's: it calls
    // the daemon through the preload and renders whatever the daemon answers.
    function buildConnectorsPane() {
      var pane = doc.createElement('div');
      pane.className = 'muse-menu is-sub';
      pane.setAttribute('role', 'menu');
      pane.setAttribute('aria-label', 'Conectores');
      pane.appendChild(makeHead('Conectores', function () { renderPane('main'); }));

      var isy = connectors.isymcp || {};
      var row = el(doc, 'div', 'muse-conn');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', 'IsyMCP');
      var ico = el(doc, 'span', 'muse-conn-ico');
      ico.appendChild(svgIcon(doc, 'isymcp'));
      row.appendChild(ico);
      var txt = el(doc, 'span', 'muse-conn-txt');
      var title = el(doc, 'span', 'ti', 'IsyMCP');
      var dotState = isy.connected ? 'on' : (isy.error ? 'err' : 'off');
      title.appendChild(el(doc, 'span', 'muse-dot' + (dotState === 'on' ? '' : ' ' + dotState)));
      txt.appendChild(title);
      txt.appendChild(el(doc, 'span', 'de', connectorSummary(isy)));
      row.appendChild(txt);
      pane.appendChild(row);

      if (isy.error && !isy.connected) {
        pane.appendChild(el(doc, 'div', 'muse-switch-note warn', isy.error));
      }
      var actions = el(doc, 'div', 'muse-conn-actions');
      var inspect = el(doc, 'button', 'muse-btn', 'Ver MCPs');
      inspect.type = 'button';
      inspect.addEventListener('click', function () { showChip('done', 'IsyMCP: ' + connectorSummary(connectors.isymcp || {}) + ' — pide el catálogo desde el chat.'); });
      if (!isy.connected) inspect.setAttribute('aria-disabled', 'true');
      actions.appendChild(inspect);
      pane.appendChild(actions);

      pane.appendChild(el(doc, 'div', 'muse-menu-sep'));

      // ---- the switch ----
      var mode = flowMode();
      var switchRow = el(doc, 'div', 'muse-conn');
      var swIco = el(doc, 'span', 'muse-conn-ico');
      swIco.appendChild(svgIcon(doc, 'bolt'));
      switchRow.appendChild(swIco);
      var swTxt = el(doc, 'span', 'muse-conn-txt');
      swTxt.appendChild(el(doc, 'span', 'ti', 'Modo Flow'));
      swTxt.appendChild(el(doc, 'span', 'de', mode.active
        ? 'Auto-acepta todo · quedan ' + formatRemaining(mode.remainingMs) + (mode.restored ? ' · recordado' : '')
        : 'El agente pide permiso en cada acción'));
      switchRow.appendChild(swTxt);
      var sw = el(doc, 'button', 'muse-switch');
      sw.type = 'button';
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-label', 'Modo Flow');
      sw.setAttribute('aria-checked', mode.active ? 'true' : 'false');
      if (mode.busy) sw.setAttribute('aria-busy', 'true');
      sw.appendChild(el(doc, 'span', 'knob'));
      sw.addEventListener('click', function (event) {
        event.preventDefault();
        toggleFlowMode();
      });
      switchRow.appendChild(sw);
      pane.appendChild(switchRow);

      pane.appendChild(el(doc, 'div', 'muse-switch-note',
        'Con el switch encendido el agente escribe, ejecuta y usa IsyMCP sin preguntar. ' +
        'Las credenciales (.ssh, .gnupg, .aws), el perfil de Muse y la papelera siguen negados. ' +
        'Se apaga solo a las ' + Math.round(SWITCH_MINUTES / 60) + ' h o al tocar el switch.'));

      pane.appendChild(el(doc, 'div', 'muse-menu-sep'));
      pane.appendChild(el(doc, 'div', 'muse-menu-empty',
        'Gmail, Drive y GitHub no están aquí: Meta los sirve desde su lado y no hay ruta para un conector propio. IsyMCP sí, porque va por este nodo.'));
      return pane;
    }

    // The submenu subtitle tells the truth at a glance: how many MCPs the hub
    // answered with, or that it has not been probed / is down.
    function connectorHint() {
      var isy = connectors.isymcp || {};
      if (isy.connected) {
        var n = Number(isy.servers) || 0;
        return n ? 'IsyMCP \u00b7 ' + n + (n === 1 ? ' MCP conectado' : ' MCPs conectados') : 'IsyMCP \u00b7 conectado';
      }
      return isy.error ? 'IsyMCP \u00b7 no conectado' : 'IsyMCP y el switch Modo Flow';
    }

    function connectorSummary(isy) {
      if (isy.connected) {
        var parts = [];
        if (isy.servers) parts.push(isy.servers + (isy.servers === 1 ? ' MCP' : ' MCPs'));
        if (isy.tools) parts.push(isy.tools + (isy.tools === 1 ? ' tool' : ' tools'));
        return parts.length ? 'conectado · ' + parts.join(' · ') : 'conectado';
      }
      return isy.error ? 'no conectado' : 'sin comprobar';
    }

    // The switch state lives in the daemon (protected state dir), never in the
    // page. Reading it from `status` keeps one source of truth; a failed read
    // renders OFF rather than pretending.
    function flowMode() {
      var fl = status.flow || {};
      return {
        active: Boolean(fl.active),
        mode: fl.mode || 'granted',
        remainingMs: Number(fl.remainingMs) || 0,
        busy: Boolean(state.flowBusy),
        // True when this window restored the switch from the remembered
        // position: the pane says so instead of implying Danny just clicked.
        restored: Boolean(status.flowRestored),
      };
    }

    // One click = one broker round-trip. The pane re-renders from the daemon's
    // answer, so the knob never lies about the real state: if the daemon says
    // off, the switch goes back off.
    function toggleFlowMode() {
      if (state.flowBusy) return;
      var next = !flowMode().active;
      state.flowBusy = true;
      renderPane('connectors');
      var finish = function (out, failure) {
        state.flowBusy = false;
        if (failure) {
          showChip('error', 'No pude cambiar Modo Flow: ' + failure);
        } else if (out && out.flow) {
          status.flow = out.flow;
          showChip(out.flow.active ? 'done' : 'done', out.flow.active
            ? 'Modo Flow encendido · todo se auto-acepta'
            : 'Modo Flow apagado · vuelvo a pedir permiso');
        }
        if (state.pane === 'connectors') renderPane('connectors');
      };
      // The setter is looked up only after `broker` is known to exist; reading
      // broker.flowOn on a null broker threw the first version of this code.
      if (!broker || typeof broker !== 'object') { finish(null, 'el shell no expone el switch'); return; }
      var setter = next ? broker.flowOn : broker.flowOff;
      if (typeof setter !== 'function') { finish(null, 'el shell no expone el switch'); return; }
      try {
        var res = setter.apply(broker, next ? [SWITCH_MINUTES] : []);
        if (res && typeof res.then === 'function') { res.then(function (o) { finish(o); }).catch(function (e) { finish(null, e && e.message); }); return; }
        finish(res);
      } catch (e) { finish(null, e && e.message); }
    }

    // ----- routines pane -----
    function buildRoutinesPane() {
      var pane = doc.createElement('div');
      pane.className = 'muse-menu is-sub';
      pane.setAttribute('role', 'menu');
      pane.setAttribute('aria-label', 'Rutinas Flow');
      pane.appendChild(makeHead('Rutinas Flow', function () { renderPane('main'); }));
      var statusDiv = el(doc, 'div', 'muse-menu-status');
      statusDiv.innerHTML = statusLine();
      pane.appendChild(statusDiv);
      if (!routines.length) {
        pane.appendChild(el(doc, 'div', 'muse-menu-empty', 'Sin rutinas. Crea la primera con el bot\u00f3n de abajo.'));
      }
      routines.forEach(function (r) {
        var item = makeItem(null, r.title, r.description || '', function () { runRoutine(r.id); }, { mono: r.monogram || (r.title || '?').slice(0, 2).toUpperCase(), tag: r.needsTurn ? 'turno' : null, running: state.running && state.running.id === r.id });
        item.setAttribute('data-id', r.id);
        pane.appendChild(item);
      });
      pane.appendChild(el(doc, 'div', 'muse-menu-sep'));
      var editItem = makeItem('pencil', 'Editar rutinas…', 'Añadir, cambiar o quitar', function () { renderPane('editor'); });
      editItem.setAttribute('data-muse-action', 'open-editor');
      pane.appendChild(editItem);
      pane.appendChild(el(doc, 'div', 'muse-menu-foot', 'Se ejecutan en el chat: recibos, aprobaciones y undo como si lo escribieras t\u00fa.'));
      return pane;
    }

    // ----- editor pane -----
    function buildEditorPane() {
      var pane = doc.createElement('div');
      pane.className = 'muse-menu is-sub is-editor';
      pane.setAttribute('role', 'dialog');
      pane.setAttribute('aria-label', 'Editar rutinas');
      pane.appendChild(makeHead(editorDraft ? (editorDraft.id ? 'Editar rutina' : 'Nueva rutina') : 'Editar rutinas', function () { editorDraft = null; editorErrors = null; renderPane('routines'); }));

      if (editorDraft) {
        pane.appendChild(buildRoutineForm());
        return pane;
      }

      var body = el(doc, 'div', 'muse-editor');
      var list = el(doc, 'div', 'muse-editor-list');
      routines.forEach(function (r) {
        var row = el(doc, 'div', 'muse-editor-row');
        row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:9px';
        row.appendChild(el(doc, 'span', 'ti', r.title));
        var spacer = el(doc, 'span', '');
        spacer.style.cssText = 'flex:1';
        row.appendChild(spacer);
        var edit = el(doc, 'button', 'muse-btn icon');
        edit.type = 'button';
        edit.setAttribute('aria-label', 'Editar ' + r.title);
        edit.setAttribute('data-muse-action', 'edit');
        edit.title = 'Editar';
        edit.appendChild(svgIcon(doc, 'pencil'));
        edit.addEventListener('click', function () { editorDraft = { id: r.id, monogram: r.monogram || '', title: r.title, description: r.description || '', prompt: r.prompt, needsTurn: !!r.needsTurn }; renderPane('editor'); });
        row.appendChild(edit);
        var del = el(doc, 'button', 'muse-btn icon');
        del.type = 'button';
        del.setAttribute('aria-label', 'Eliminar ' + r.title);
        del.setAttribute('data-muse-action', 'delete');
        del.title = 'Eliminar';
        del.appendChild(svgIcon(doc, 'trash'));
        del.addEventListener('click', function () {
          saveRoutines(routines.filter(function (x) { return x.id !== r.id; }), function (res) {
            if (!res.ok) showChip('error', 'No pude eliminar la rutina: ' + (res.errors || []).join(', '));
            else renderPane('editor');
          });
        });
        row.appendChild(del);
        list.appendChild(row);
      });
      body.appendChild(list);

      var add = el(doc, 'button', 'muse-btn');
      add.type = 'button';
      add.setAttribute('data-muse-action', 'new-routine');
      add.appendChild(svgIcon(doc, 'plus'));
      add.appendChild(el(doc, 'span', '', 'Nueva rutina'));
      add.addEventListener('click', function () {
        editorDraft = { id: '', monogram: '', title: '', description: '', prompt: '', needsTurn: false };
        editorErrors = null;
        renderPane('editor');
      });
      var addRow = el(doc, 'div', '');
      addRow.style.cssText = 'display:flex;justify-content:flex-end;margin:8px 0 2px';
      addRow.appendChild(add);
      body.appendChild(addRow);

      pane.appendChild(body);
      pane.appendChild(el(doc, 'div', 'muse-menu-foot', 'Se guardan en ' + (config.flowsPathLabel || 'flows.json del perfil') + '.'));
      return pane;
    }
    // ----- routine form (editing one routine inside the editor pane) -----
    function fieldRow(labelText, inputNode, hint) {
      var wrap = doc.createElement('div');
      wrap.appendChild(el(doc, 'label', '', labelText));
      wrap.appendChild(inputNode);
      if (hint) wrap.appendChild(el(doc, 'div', 'hint', hint));
      return wrap;
    }

    function buildRoutineForm() {
      var d = editorDraft || { id: '', monogram: '', title: '', description: '', prompt: '', needsTurn: false };
      var form = el(doc, 'div', 'muse-editor');
      var title = doc.createElement('input');
      title.type = 'text';
      title.value = d.title || '';
      title.setAttribute('placeholder', 'Nombre de la rutina');
      var mono = doc.createElement('input');
      mono.type = 'text';
      mono.value = d.monogram || '';
      mono.setAttribute('placeholder', 'CI');
      mono.style.cssText = 'width:64px';
      var desc = doc.createElement('input');
      desc.type = 'text';
      desc.value = d.description || '';
      desc.setAttribute('placeholder', 'Qu\u00e9 hace (una l\u00ednea)');
      var prompt = doc.createElement('textarea');
      prompt.value = d.prompt || '';
      prompt.setAttribute('placeholder', 'El prompt que se escribe en el chat\u2026');
      var turn = doc.createElement('input');
      turn.type = 'checkbox';
      turn.checked = !!d.needsTurn;
      var turnLabel = doc.createElement('label');
      turnLabel.className = 'chk';
      turnLabel.appendChild(turn);
      turnLabel.appendChild(el(doc, 'span', '', 'Necesita turno (pide "Aprobar todo este turno")'));

      form.appendChild(fieldRow('Nombre', title));
      form.appendChild(fieldRow('Monograma (opcional)', mono, '2 o 3 letras del chip; vac\u00edo = iniciales del nombre.'));
      form.appendChild(fieldRow('Descripci\u00f3n', desc));
      form.appendChild(fieldRow('Prompt', prompt));
      form.appendChild(fieldRow('', turnLabel));

      if (editorErrors && editorErrors.length) {
        form.appendChild(el(doc, 'div', 'err', editorErrors.join('\n')));
      }

      var actions = el(doc, 'div', 'actions');
      var cancel = el(doc, 'button', 'muse-btn', 'Cancelar');
      cancel.type = 'button';
      cancel.setAttribute('data-muse-action', 'cancel');
      cancel.addEventListener('click', function () { editorDraft = null; editorErrors = null; renderPane('routines'); });
      var spacer = el(doc, 'span', 'spacer');
      var save = el(doc, 'button', 'muse-btn primary', d.id ? 'Guardar' : 'Crear');
      save.type = 'button';
      save.setAttribute('data-muse-action', 'save');
      save.addEventListener('click', function () {
        var candidate = {
          id: d.id || slugify(title.value || d.title || ''),
          monogram: mono.value,
          title: title.value,
          description: desc.value,
          prompt: prompt.value,
          needsTurn: turn.checked,
        };
        var n = normalizeRoutine(candidate);
        if (!n.ok) { editorDraft = candidate; editorErrors = n.errors; renderPane('editor'); return; }
        var isNew = !d.id;
        var next = isNew ? routines.concat([n.routine]) : routines.map(function (r) { return r.id === d.id ? n.routine : r; });
        saveRoutines(next, function (res) {
          if (!res.ok) { editorDraft = candidate; editorErrors = res.errors || ['no se pudo guardar']; renderPane('editor'); return; }
          editorDraft = null;
          editorErrors = null;
          renderPane('routines');
        });
      });
      actions.appendChild(cancel);
      actions.appendChild(spacer);
      actions.appendChild(save);
      form.appendChild(actions);
      return form;
    }

    // ----- status chip (above the composer while a flow runs) -----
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
      x.className = 'close';
      x.setAttribute('aria-label', 'Cerrar aviso');
      x.textContent = '\u00d7';
      x.addEventListener('click', hideChip);
      chip.appendChild(x);
      // Floating badge, anchored to the composer's top-right corner: that is
      // where the send button and the pointer already are, so the message
      // appears next to what the operator is looking at instead of pushing the
      // composer down as a full-width bar.
      doc.body.appendChild(chip);
      positionChip();
      armChipTimer(kind);
    }

    // Anchors the badge just above the composer, right-aligned with it and
    // clamped to the viewport. Re-run on resize (and when the chip is shown).
    function positionChip() {
      if (!chip) return;
      var composer = findComposer(doc);
      if (!composer || typeof composer.getBoundingClientRect !== 'function') {
        chip.style.left = '50%';
        chip.style.transform = 'translateX(-50%)';
        chip.style.bottom = '96px';
        chip.style.top = 'auto';
        return;
      }
      var r = composer.getBoundingClientRect();
      var width = chip.offsetWidth || 240;
      // 12px of breathing room from the composer's right edge, never off-screen.
      var left = r.right - width;
      var maxLeft = (win.innerWidth || 1280) - width - 12;
      if (left > maxLeft) left = maxLeft;
      if (left < 12) left = 12;
      chip.style.left = Math.round(left) + 'px';
      chip.style.transform = 'none';
      chip.style.top = 'auto';
      chip.style.bottom = Math.round(((win.innerHeight || 860) - r.top) + 8) + 'px';
    }

    // Status messages are transient: they leave on their own so the composer
    // stays clean. Errors stay until dismissed or until the next message.
    var chipTimer = null;
    function armChipTimer(kind) {
      if (chipTimer) { clearTimeout(chipTimer); chipTimer = null; }
      if (kind === 'error') return;
      chipTimer = setTimeout(function () { chipTimer = null; hideChip(); }, 4200);
    }

    function hideChip() {
      if (chipTimer) { clearTimeout(chipTimer); chipTimer = null; }
      if (chip && chip.parentElement) chip.parentElement.removeChild(chip);
      chip = null;
    }

    function flashChip() {
      if (!chip) return;
      chip.classList.remove('flash');
      void chip.offsetWidth;
      chip.classList.add('flash');
    }

    // ----- running a routine -----
    function stopPolling() { if (state.poll) { clearInterval(state.poll); state.poll = null; } }

    function finishFlow(outcome) {
      var title = state.running ? state.running.title : 'Flow';
      var id = state.running ? state.running.id : null;
      stopPolling();
      state.running = null;
      state.seenStreaming = false;
      if (outcome === 'done') {
        showChip('done', '<b>Flow terminado:</b> ' + escapeHtml(title) + '<br><span class="muted">Si algo cambi\u00f3 archivos, puedes deshacerlo.</span>', [
          { label: 'Deshacer', primary: true, onClick: function () { requestUndo(id, title); } },
        ]);
      }
    }

    function requestUndo(id, title) {
      var composer = findComposer(doc);
      if (!composer) { showChip('error', 'No encontr\u00e9 el cuadro de texto para pedir el deshacer.'); return; }
      if (!setComposerText(composer, undoRequestText(title), win)) { showChip('error', 'No pude escribir la petici\u00f3n de deshacer.'); return; }
      submitComposer(composer, doc, win);
      showChip('done', 'Petici\u00f3n de deshacer enviada \u2014 revisa el chat.');
    }

    function runRoutine(id) {
      var routine = null;
      routines.forEach(function (r) { if (r.id === id) routine = r; });
      if (!routine) return false;
      var composer = findComposer(doc);
      if (!composer) { showChip('error', 'No encontr\u00e9 el cuadro de texto. Recarga la p\u00e1gina y vuelve a intentar.'); return false; }
      if (!setComposerText(composer, buildRoutinePrompt(routine), win)) {
        showChip('error', 'No pude escribir en el cuadro de texto.');
        return false;
      }
      var res = submitComposer(composer, doc, win);
      if (!res.ok) { showChip('error', 'No pude enviar el mensaje.'); return false; }
      state.running = { id: routine.id, title: routine.title };
      state.seenStreaming = false;
      showChip('running', '<b>Flow corriendo:</b> ' + escapeHtml(routine.title) + '<br><span class="muted">Muse est\u00e1 trabajando en el chat.</span>', [
        { label: 'Parar', onClick: function () { var s = findStopButton(doc); if (s) s.click(); } },
      ]);
      if (state.pane === 'routines') renderPane('routines');
      var waitedMs = 0;
      state.poll = setInterval(function () {
        if (!state.running) { stopPolling(); return; }
        waitedMs += 700;
        var stop = findStopButton(doc);
        if (stop) state.seenStreaming = true;
        else if (state.seenStreaming) { finishFlow('done'); return; }
        if (waitedMs > 10 * 60 * 1000) { stopPolling(); showChip('done', '<b>Flow:</b> ' + escapeHtml(routine.title) + ' \u2014 lleva m\u00e1s de 10 min; si termin\u00f3, deshaz desde el chat.'); state.running = null; }
      }, 700);
      return true;
    }

    // ----- installing the pill in the composer row -----
    function installPill() {
      var composer = findComposer(doc);
      if (!composer) return false;
      pageAttach = findAttachButton(doc, composer);
      if (attachBtn && attachBtn.isConnected) return true;
      attachBtn = doc.createElement('button');
      attachBtn.type = 'button';
      attachBtn.className = 'muse-attach-btn';
      attachBtn.setAttribute('aria-label', 'A\u00f1adir al mensaje');
      attachBtn.setAttribute('aria-haspopup', 'menu');
      attachBtn.setAttribute('aria-expanded', 'false');
      attachBtn.title = 'A\u00f1adir \u2014 archivos, carpeta, portapapeles o rutinas Flow';
      attachBtn.appendChild(svgIcon(doc, 'clip'));
      attachBtn.appendChild(svgIcon(doc, 'caret'));
      attachBtn.addEventListener('click', function (e) {
        e.preventDefault();
        if (state.pane) { closePane(); return; }
        openMenu();
      });
      attachBtn.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown') { e.preventDefault(); if (!state.pane) openMenu(); }
        else if (e.key === 'Escape') closePane();
      });
      var row = closestButtonRow(composer);
      var mic = findMicButton(row);
      var send = findSendButton(row);
      try {
        if (pageAttach && pageAttach.parentElement) {
          // Meta's "+" exists: take its exact place. Hide, never remove (React
          // owns the node); our pill replaces it in the same position.
          if (pageAttach.getAttribute('data-muse-flow-hidden') !== '1') {
            pageAttach.style.setProperty('display', 'none', 'important');
            pageAttach.setAttribute('data-muse-flow-hidden', '1');
            pageAttach.setAttribute('tabindex', '-1');
            pageAttach.setAttribute('aria-hidden', 'true');
          }
          pageAttach.parentElement.insertBefore(attachBtn, pageAttach.nextSibling);
        } else if (row) {
          // No "+" on the page (new layout): our pill becomes the leftmost
          // control of the row, before the mic / send button.
          attachBtn.classList.add('is-own-slot');
          if (mic && mic.parentElement) mic.parentElement.insertBefore(attachBtn, mic);
          else if (send && send.parentElement) send.parentElement.insertBefore(attachBtn, send);
          else row.appendChild(attachBtn);
        } else return false;
      } catch (e) { attachBtn = null; return false; }
      return attachBtn.isConnected;
    }

    function openMenu() {
      closePane();
      pageAttach = findAttachButton(doc, findComposer(doc));
      renderPane('main');
    }

    // Click outside closes the pane; Escape closes (once per pane level is
    // not worth the complexity: Esc closes the whole menu).
    //
    // "Outside" is decided by WHERE THE CLICK STARTED, not by what is mounted
    // when the event reaches the document. An item with a sub-pane re-renders
    // inside its own click handler, so by the time the event bubbles here the
    // node that was clicked has been unmounted and `paneNode.contains(e.target)`
    // is false — which used to close every sub-pane in the very click that
    // opened it (the "solo pasa con Flow y Conectores" bug). Walking the
    // composed path is immune to re-rendering.
    function clickStartedInsideMenu(e) {
      // Preferred: the composed path, which the browser fixes at dispatch time.
      var path = typeof e.composedPath === 'function' ? e.composedPath() : null;
      if (path && path.length) {
        for (var i = 0; i < path.length; i += 1) {
          var item = path[i];
          if (!item || !item.classList) continue;
          if (item.classList.contains('muse-menu')) return true;
          if (attachBtn && item === attachBtn) return true;
        }
        return false;
      }
      // Fallback (and what the unit tests drive): walk up from the target.
      // A detached node has lost its parent chain, so remember the pane the
      // item belonged to when it was mounted: `paneNode.isConnected` tells us
      // whether the click could only have come from inside a re-render.
      var node = e.target;
      var guard = 0;
      while (node && guard < 64) {
        if (node.classList && node.classList.contains('muse-menu')) return true;
        if (attachBtn && node === attachBtn) return true;
        node = node.parentNode || node.parentElement;
        guard += 1;
      }
      return false;
    }
    doc.addEventListener('click', function (e) {
      if (!state.pane || !paneNode) return;
      // A click whose target is no longer in the document cannot have come
      // from outside the menu: the menu is open, so it came from the pane that
      // this very click just re-rendered. Treat it as inside.
      var target = e.target;
      if (target && target.isConnected === false) return;
      if (clickStartedInsideMenu(e)) return;
      closePane();
    });
    doc.addEventListener('keydown', function (e) {
      if (!state.pane || !paneNode) return;
      if (e.key === 'Escape') { e.preventDefault(); closePane(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        // Roving focus inside the pane's menu items (form fields keep their keys).
        var target = e.target;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
        var items = Array.prototype.slice.call(paneNode.querySelectorAll('.muse-menu-item'));
        if (!items.length) return;
        var idx = items.indexOf(target);
        var next = e.key === 'ArrowDown' ? items[(idx + 1 + items.length) % items.length] : items[(idx - 1 + items.length) % items.length];
        if (next) { e.preventDefault(); next.focus(); }
      }
    });
    win.addEventListener('resize', function () { if (paneNode) positionPane(); });

    var observer = null;
    function attach() {
      installPill();
      var composer = findComposer(doc);
      state.composerFound = !!composer;
      state.attached = !!(attachBtn && attachBtn.isConnected);
    }
    try {
      observer = new win.MutationObserver(function () { attach(); });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
    } catch (e) { console.warn('[muse-flow] sin MutationObserver:', e); }
    attach();
    loadRoutines();

    win.__museFlow = {
      destroy: function () {
        stopPolling();
        closePane();
        try { if (observer) observer.disconnect(); } catch (e) { /* noop */ }
      },
      status: function () {
        var fl = status.flow || {};
        var isy = connectors.isymcp || {};
        return {
          installed: true,
          attached: state.attached,
          composerFound: state.composerFound,
          running: state.running ? state.running.id : null,
          routines: state.routines,
          routinesSource: state.routinesSource,
          pane: state.pane,
          menuButton: !!(attachBtn && attachBtn.isConnected),
          pageAttachHidden: !!(pageAttach && pageAttach.getAttribute('data-muse-flow-hidden') === '1'),
          // The connector + the switch, exactly as the daemon reported them.
          connectors: {
            isymcp: { connected: Boolean(isy.connected), servers: isy.servers ?? null, tools: isy.tools ?? null, error: isy.error ?? null },
          },
          flowSwitch: {
            active: Boolean(fl.active),
            mode: fl.mode || 'granted',
            remainingMs: Number(fl.remainingMs) || 0,
            busy: Boolean(state.flowBusy),
            restored: Boolean(status.flowRestored),
          },
        };
      },
      openMenu: openMenu,
      openRoutines: function () { openMenu(); renderPane('routines'); },
      run: runRoutine,
    };
    win.__museFlowInstalled = true;
    console.info('[muse-flow] instalado (menu pill: ' + state.attached + ', rutinas: ' + routines.length + ')');
    return win.__museFlow;
  }

  var api = {
    validateFlows: validateFlows,
    mergeRoutines: mergeRoutines,
    normalizeRoutine: normalizeRoutine,
    slugify: slugify,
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
    crc32: crc32,
    buildStoredZip: buildStoredZip,
    planFolderBatches: planFolderBatches,
    BLOCK_LIMIT: BLOCK_LIMIT,
    FOLDER_ZIP_THRESHOLD: FOLDER_ZIP_THRESHOLD,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined' && window.__MUSE_FLOW_CONFIG__) {
    try { installFlowUI(window.__MUSE_FLOW_CONFIG__); } catch (e) { console.warn('[muse-flow] install failed', e); }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
