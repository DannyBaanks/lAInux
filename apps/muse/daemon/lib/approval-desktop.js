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
// dialog renders: a scrollable detail block, a folder line and a fingerprint.
function payloadFor(request, timeoutMs) {
  const { title } = describe(request);
  const params = request.params || {};
  let kind = 'other';
  let detail = '';
  let folder = '';
  if (request.command_id === 'shell.exec') {
    kind = 'shell';
    detail = preview(params.command);
    folder = params.cwd ?? '~';
  } else if (request.command_id === 'files.write') {
    kind = 'write';
    const content = String(params.content ?? '');
    detail = `Archivo: ${params.path}\nTamaño: ${Buffer.byteLength(content)} bytes (si existe, se sobrescribe)\n\nContenido:\n${preview(content)}`;
    folder = params.path ? path.dirname(params.path) : '';
  } else if (request.command_id === 'files.mkdir') {
    kind = 'mkdir';
    detail = `Carpeta: ${params.path}${params.create_intermediates ? '\n(también crea las carpetas padre que falten)' : ''}`;
    folder = params.path ?? '';
  } else {
    detail = preview(JSON.stringify(params, null, 2));
  }
  return {
    title,
    kind,
    detail,
    folder,
    digest: request.digest ? request.digest.slice(0, 12) : null,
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
