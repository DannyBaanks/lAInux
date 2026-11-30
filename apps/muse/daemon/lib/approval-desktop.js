'use strict';

// Desktop approval channel: asks through the Muse desktop shell instead
// of a flat zenity box. The shell shows the styled mouse-only dialog
// (approval-dialog.html) with the same visual language as the Flow picker:
// dark app theme, neon green accent, scrollable command, discreet folder +
// request fingerprint, clear Permitir/Rechazar buttons.
//
// Fallback: when the shell is down, too old to know `approval.ask`, or the
// broker errors, this channel asks with zenity exactly as before, so
// approvals never depend on the shell being up. When another channel
// answers first (the broker aborts this request), it abstains WITHOUT
// falling back to zenity: showing a second dialog after the answer was
// already decided would be a bug, not a fallback.
//
// The dialog only answers to a mouse click (keyboard swallowed in the page
// + focus handed back to the operator's window by the shell). A turn answer
// ('Aprobar todo este turno') only ever appears when request.turnOffered is
// true, i.e. the gate already checked the request sits inside a folder the
// operator granted: a turn never widens a grant.
const path = require('node:path');
const { brokerRequest } = require('../../client/broker');
const { createZenityChannel, describe, preview, TURN_BUTTON } = require('./approval');

// Structured payload for the styled dialog. describe() keeps serving the
// flat zenity text; this one splits the same request into the fields the
// dialog renders as the app's own approval card: a question line, one row
// per detail (Acción / Carpeta / Archivo / Destino / Huella) and a scrollable
// block with the command or the content.
const ACTION_LABELS = {
  'shell.exec': 'Ejecutar un comando',
  'files.write': 'Escribir un archivo',
  'files.mkdir': 'Crear una carpeta',
  'workspace.files.read': 'Leer un archivo',
  'workspace.files.list': 'Listar una carpeta',
  'workspace.files.search': 'Buscar en archivos',
  'node.system.which': 'Buscar un programa en el PATH',
  'isymcp.hub_discover': 'Explorar el hub de IsyMCP',
  'isymcp.hub_describe': 'Leer una herramienta de IsyMCP',
  'isymcp.hub_execute': 'Ejecutar una herramienta de IsyMCP',
  'isymcp.agentspipeline': 'Orquestar agentes con IsyMCP',
};

function payloadFor(request, timeoutMs) {
  const { title } = describe(request);
  const params = request.params || {};
  const actionId = request.action_id ?? request.actionId;
  const label = ACTION_LABELS[request.command_id] || ACTION_LABELS[actionId]
    || request.command_id || actionId || 'Acción';
  const rows = [{ label: 'Acción', value: label }];
  let kind = 'other';
  let detail = '';
  let folder = '';
  let question = '¿Permitir a Muse realizar esta acción?';
  if (request.command_id === 'shell.exec') {
    kind = 'shell';
    question = '¿Permitir a Muse ejecutar este comando?';
    detail = preview(params.command);
    folder = params.cwd ?? '~';
    rows.push({ label: 'Carpeta', value: folder });
  } else if (request.command_id === 'files.write') {
    kind = 'write';
    question = '¿Permitir a Muse escribir este archivo?';
    const content = String(params.content ?? '');
    detail = preview(content);
    folder = params.path ? path.dirname(params.path) : '';
    rows.push({ label: 'Archivo', value: params.path ?? '' });
    rows.push({ label: 'Tamaño', value: `${Buffer.byteLength(content)} bytes (si existe, se sobrescribe)` });
  } else if (request.command_id === 'files.mkdir') {
    kind = 'mkdir';
    question = '¿Permitir a Muse crear esta carpeta?';
    detail = params.create_intermediates ? 'También crea las carpetas padre que falten.' : '';
    folder = params.path ?? '';
    rows.push({ label: 'Carpeta', value: folder });
  } else if (actionId === 'connector.isymcp') {
    kind = 'isymcp';
    question = '¿Permitir a Muse usar IsyMCP?';
    detail = preview(JSON.stringify(params, null, 2));
    rows.push({ label: 'Destino', value: request.target || 'isymcp' });
  } else if (['workspace.files.list', 'workspace.files.read', 'workspace.files.search', 'node.system.which'].includes(actionId)) {
    kind = 'read';
    question = '¿Permitir a Muse leer fuera de tus carpetas?';
    rows.push({ label: 'Objetivo', value: request.target || '' });
  } else {
    detail = preview(JSON.stringify(params, null, 2));
    if (request.target) rows.push({ label: 'Objetivo', value: request.target });
  }
  if (request.digest) rows.push({ label: 'Huella', value: request.digest.slice(0, 12) });
  return {
    title,
    question,
    action: label,
    kind,
    detail,
    folder,
    digest: request.digest ? request.digest.slice(0, 12) : null,
    rows,
    turnOffered: Boolean(request.turnOffered),
    timeoutMs,
  };
}

function createDesktopChannel({ profile, timeoutMs = 110000, brokerRequestImpl = brokerRequest, zenityChannel = null, logger = console, env = process.env } = {}) {
  const fallback = zenityChannel ?? createZenityChannel({ timeoutMs, env, logger });
  return {
    name: 'desktop',
    available: () => Boolean(env.DISPLAY || env.WAYLAND_DISPLAY),
    async ask(request, { signal } = {}) {
      const payload = payloadFor(request, timeoutMs);
      try {
        const result = await brokerRequestImpl(profile, 'approval.ask', payload, { timeoutMs: timeoutMs + 10000, signal });
        if (result && typeof result.approved === 'boolean') {
          return { approved: result.approved, scope: result.scope ?? 'once' };
        }
        return null; // the shell answered something unusable: abstain
      } catch (error) {
        if (signal?.aborted) return null; // another channel won: no second dialog
        logger.error(`[muse-node] desktop approval unavailable (${error.message}); falling back to zenity`);
        return fallback.ask(request, { signal });
      }
    },
  };
}

module.exports = { createDesktopChannel, payloadFor, TURN_BUTTON };
