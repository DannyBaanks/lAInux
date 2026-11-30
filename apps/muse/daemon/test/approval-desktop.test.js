'use strict';

// Tests for the desktop approval channel (approval-desktop.js): the shell
// dialog first, zenity only when the shell cannot answer, and never a
// second dialog after another channel already won.
const os = require('node:os');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopChannel, payloadFor } = require('../lib/approval-desktop');

// Ruta genérica bajo $HOME (nunca la ruta privada de una estación de trabajo).
const HOME = os.homedir();
const quiet = { log() {}, error() {} };
const ENV = { DISPLAY: ':0' };

function fakeZenity(answer) {
  const calls = [];
  return {
    calls,
    channel: {
      name: 'zenity-stub',
      available: () => true,
      async ask(request) { calls.push(request); return answer; },
    },
  };
}

test('payloadFor: shell.exec lleva comando, carpeta, filas y huella corta', () => {
  const p = payloadFor({ command_id: 'shell.exec', params: { command: 'echo hola', cwd: '' + HOME + '' }, digest: 'abcdef0123456789', turnOffered: false }, 110000);
  assert.equal(p.kind, 'shell');
  assert.ok(p.detail.includes('echo hola'));
  assert.equal(p.folder, '' + HOME + '');
  assert.equal(p.digest, 'abcdef012345');
  assert.equal(p.turnOffered, false);
  assert.equal(p.timeoutMs, 110000);
  assert.equal(p.question, '¿Permitir a Muse ejecutar este comando?');
  assert.deepEqual(p.rows[0], { label: 'Acción', value: 'Ejecutar un comando' });
  assert.ok(p.rows.some((r) => r.label === 'Carpeta' && r.value === HOME));
  assert.ok(p.rows.some((r) => r.label === 'Huella' && r.value === 'abcdef012345'));
});

test('payloadFor: files.write lleva archivo y tamaño en filas, contenido en el detalle; mkdir la ruta', () => {
  const p = payloadFor({ command_id: 'files.write', params: { path: '/tmp/a.txt', content: 'hola' }, digest: 'ff'.repeat(32) }, 110000);
  assert.equal(p.kind, 'write');
  assert.ok(p.detail.includes('hola'));
  assert.equal(p.folder, '/tmp');
  assert.ok(p.rows.some((r) => r.label === 'Archivo' && r.value === '/tmp/a.txt'));
  assert.ok(p.rows.some((r) => r.label === 'Tamaño' && r.value.includes('4 bytes')));
  const m = payloadFor({ command_id: 'files.mkdir', params: { path: '/tmp/nueva', create_intermediates: true } }, 110000);
  assert.equal(m.kind, 'mkdir');
  assert.ok(m.detail.includes('padre'));
  assert.ok(m.rows.some((r) => r.label === 'Carpeta' && r.value === '/tmp/nueva'));
});

test('payloadFor: IsyMCP lleva la acción y el destino, con los argumentos en el detalle', () => {
  const p = payloadFor({ command_id: 'isymcp.hub_execute', action_id: 'connector.isymcp', target: 'isymcp:rea', params: { server: 'rea', tool: 'open_binary', arguments: { path: '/x' } }, digest: 'ab'.repeat(32) }, 110000);
  assert.equal(p.kind, 'isymcp');
  assert.deepEqual(p.rows[0], { label: 'Acción', value: 'Ejecutar una herramienta de IsyMCP' });
  assert.ok(p.rows.some((r) => r.label === 'Destino' && r.value === 'isymcp:rea'));
  assert.ok(p.detail.includes('open_binary'));
});

test('el canal pregunta al shell con approval.ask y devuelve su respuesta', async () => {
  const calls = [];
  const broker = async (profile, method, params, opts) => {
    calls.push({ profile, method, params, opts });
    return { approved: true, scope: 'once' };
  };
  const { channel } = fakeZenity({ approved: false });
  const ch = createDesktopChannel({ profile: '/tmp/prof', brokerRequestImpl: broker, zenityChannel: channel, logger: quiet, env: ENV });
  const answer = await ch.ask({ command_id: 'shell.exec', params: { command: 'ls', cwd: '~' }, digest: 'ab'.repeat(32), turnOffered: true });
  assert.deepEqual(answer, { approved: true, scope: 'once' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'approval.ask');
  assert.equal(calls[0].params.turnOffered, true);
  assert.ok(calls[0].params.detail.includes('ls'));
});

test('turn: la respuesta turn del shell llega con scope turn', async () => {
  const broker = async () => ({ approved: true, scope: 'turn' });
  const { channel } = fakeZenity({ approved: false });
  const ch = createDesktopChannel({ profile: '/tmp/prof', brokerRequestImpl: broker, zenityChannel: channel, logger: quiet, env: ENV });
  assert.deepEqual(await ch.ask({ command_id: 'files.write', params: { path: '/x', content: '' }, turnOffered: true }), { approved: true, scope: 'turn' });
});

test('shell caído: cae a zenity y devuelve su respuesta (sin doble diálogo)', async () => {
  const broker = async () => { throw new Error('Muse shell broker is unavailable'); };
  const stub = fakeZenity({ approved: false, scope: 'once' });
  const ch = createDesktopChannel({ profile: '/tmp/prof', brokerRequestImpl: broker, zenityChannel: stub.channel, logger: quiet, env: ENV });
  assert.deepEqual(await ch.ask({ command_id: 'shell.exec', params: { command: 'ls' } }), { approved: false, scope: 'once' });
  assert.equal(stub.calls.length, 1);
});

test('respuesta inusable del shell: se abstiene sin preguntar a zenity', async () => {
  const broker = async () => ({ ok: 1 });
  const stub = fakeZenity({ approved: true });
  const ch = createDesktopChannel({ profile: '/tmp/prof', brokerRequestImpl: broker, zenityChannel: stub.channel, logger: quiet, env: ENV });
  assert.equal(await ch.ask({ command_id: 'shell.exec', params: { command: 'ls' } }), null);
  assert.equal(stub.calls.length, 0);
});

test('otro canal ganó primero: se abstiene sin caer a zenity', async () => {
  const broker = async () => { throw new Error('Muse broker request aborted: approval.ask'); };
  const stub = fakeZenity({ approved: true });
  const ch = createDesktopChannel({ profile: '/tmp/prof', brokerRequestImpl: broker, zenityChannel: stub.channel, logger: quiet, env: ENV });
  const controller = new AbortController();
  controller.abort();
  assert.equal(await ch.ask({ command_id: 'shell.exec', params: { command: 'ls' } }, { signal: controller.signal }), null);
  assert.equal(stub.calls.length, 0);
});

test('sin display no está disponible', () => {
  const ch = createDesktopChannel({ profile: '/tmp/prof', brokerRequestImpl: async () => ({}), logger: quiet, env: {} });
  assert.equal(ch.available(), false);
});
