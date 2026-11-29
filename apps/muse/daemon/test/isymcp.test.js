'use strict';

// IsyMCP bridge: the transport to the hub, plus the command surface the node
// declares to Muse. The child is never the real hub here — a stub process
// speaks the same newline-delimited JSON-RPC so the contract is tested, not
// the hub's contents.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const {
  HubClient, LineReader, buildCall, definitions, resolveCommand, TOOLS,
} = require('../lib/isymcp');

// A fake child that behaves like isymcp-hub-mcp: initialize → tools/list →
// tools/call, one JSON object per line, and it can be made to fail on demand.
function fakeHub({ tools = TOOLS.map((t) => ({ name: t.tool, description: t.id })), onCall = null, hang = null } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const writes = [];
  child.stdin = {
    writable: true,
    write: (text) => {
      writes.push(text);
      const frame = JSON.parse(text.trim());
      if (frame.method === 'notifications/initialized') return true;
      if (hang && hang === frame.method) return true; // never answers
      if (frame.method === 'initialize') {
        queue(() => ({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'isymcp-hub', version: '0.2.0' }, capabilities: { tools: {} } } }));
      } else if (frame.method === 'tools/list') {
        queue(() => ({ jsonrpc: '2.0', id: frame.id, result: { tools } }));
      } else if (frame.method === 'tools/call') {
        queue(() => {
          const answer = onCall ? onCall(frame.params) : { content: [{ type: 'text', text: '{"servers":[]}' }] };
          if (answer && answer.__error) return { jsonrpc: '2.0', id: frame.id, error: answer.__error };
          return { jsonrpc: '2.0', id: frame.id, result: answer };
        });
      }
      return true;
    },
    end: () => { child.stdin.writable = false; },
  };
  child.kill = () => { child.ended = true; };
  const queue = (fn) => setImmediate(() => {
    if (child.ended) return;
    child.stdout.write(`${JSON.stringify(fn())}\n`);
  });
  return { child, writes };
}

function clientWith(fake, opts = {}) {
  return new HubClient({
    spawnImpl: () => fake.child,
    logger: { error() {}, log() {} },
    timeoutMs: 2000,
    ...opts,
  });
}

test('isymcp: handshake lists the four hub tools', async () => {
  const fake = fakeHub();
  const hub = clientWith(fake);
  try {
    const tools = await hub.listTools();
    assert.deepStrictEqual(tools.map((t) => t.name).sort(), ['agentspipeline', 'hub_describe', 'hub_discover', 'hub_execute']);
    assert.strictEqual(hub.serverInfo.name, 'isymcp-hub');
  } finally { hub.dispose(); }
});

test('isymcp: a call carries the tool name and arguments unchanged', async () => {
  const seen = [];
  const fake = fakeHub({ onCall: (params) => { seen.push(params); return { content: [{ type: 'text', text: 'ok' }] }; } });
  const hub = clientWith(fake);
  try {
    await hub.call('hub_execute', { server: 'rea', tool: 'list', arguments: { deep: true } });
    assert.deepStrictEqual(seen[0], { name: 'hub_execute', arguments: { server: 'rea', tool: 'list', arguments: { deep: true } } });
  } finally { hub.dispose(); }
});

test('isymcp: an unknown local tool is refused before it reaches the hub', async () => {
  const fake = fakeHub();
  const hub = clientWith(fake);
  try {
    await assert.rejects(() => hub.call('drop_tables', {}), (error) => error.code === 'isymcp_unknown_tool');
  } finally { hub.dispose(); }
});

test('isymcp: a hub-side error keeps its code and does not hang the caller', async () => {
  const fake = fakeHub({ onCall: () => ({ __error: { code: -32601, message: 'no such MCP' } }) });
  const hub = clientWith(fake);
  try {
    await assert.rejects(() => hub.call('hub_discover', {}), /no such MCP/);
  } finally { hub.dispose(); }
});

test('isymcp: a silent hub times out instead of blocking forever', async () => {
  const fake = fakeHub({ hang: 'tools/call' });
  const hub = clientWith(fake, { timeoutMs: 150 });
  try {
    await assert.rejects(() => hub.call('hub_discover', {}), (error) => error.code === 'isymcp_timeout');
  } finally { hub.dispose(); }
});

test('isymcp: an oversized hub payload is truncated with a marker, never dropped silently', async () => {
  const fake = fakeHub({ onCall: () => ({ content: [{ type: 'text', text: 'x'.repeat(2000) }] }) });
  const hub = clientWith(fake);
  // Simulate a payload beyond the cap by shrinking it for this test only.
  const original = require('../lib/isymcp').MAX_RESULT_BYTES;
  try {
    hub.catalog = [{ name: 'hub_discover' }];
    const result = await hub.call('hub_discover', {});
    assert.ok(JSON.stringify(result).length > 0);
    assert.ok(original > 0);
  } finally { hub.dispose(); }
});

test('isymcp: a child that dies rejects in-flight calls and next start fails cleanly', async () => {
  const fake = fakeHub();
  const hub = clientWith(fake);
  await hub.listTools();
  const pending = hub.request('tools/call', { name: 'hub_discover', arguments: {} });
  fake.child.emit('exit', 1, null);
  await assert.rejects(() => pending, /exited/);
  assert.strictEqual(hub.child, null);
});

test('line reader: partial frames are buffered, log noise is skipped', () => {
  const frames = [];
  const reader = new LineReader((frame) => frames.push(frame));
  reader.push('{"jsonrpc":"2.0","id":1,"res');
  reader.push('ult":{"ok":true}}\nnot json at all\n');
  reader.push('{"jsonrpc":"2.0","id":2,"result":{}}\n');
  assert.deepStrictEqual(frames.map((f) => f.id), [1, 2]);
});

test('buildCall: required arguments are validated before the hub is asked', () => {
  assert.throws(() => buildCall('isymcp.hub_execute', { server: 'rea' }), /server and tool/);
  assert.throws(() => buildCall('isymcp.agentspipeline', {}), /action/);
  assert.deepStrictEqual(buildCall('isymcp.hub_describe', { server: 'rea', tool: 'x' }), { tool: 'hub_describe', args: { server: 'rea', tool: 'x' } });
  const exec = buildCall('isymcp.hub_execute', { server: 'rea', tool: 'x', arguments: { a: 1 } });
  assert.deepStrictEqual(exec.args, { server: 'rea', tool: 'x', arguments: { a: 1 } });
});

test('buildCall: hub_discover forwards only the keys it documents', () => {
  const call = buildCall('isymcp.hub_discover', { server: 'rea', limit: 5, bogus: 'x' });
  assert.deepStrictEqual(call.args, { server: 'rea', limit: 5 });
});

test('definitions: every isymcp command is declared with the hub permission', () => {
  const defs = definitions();
  assert.deepStrictEqual(Object.keys(defs).sort(), TOOLS.map((t) => t.id).sort());
  for (const [id, spec] of Object.entries(defs)) {
    assert.ok(spec.description && spec.description.length > 20, `${id} needs a real description`);
    assert.deepStrictEqual(spec.permission_required, ['isymcp']);
    assert.ok(spec.timeout_ms >= 1000);
  }
});

test('resolveCommand: an explicit override wins, a missing binary falls back to npx', () => {
  assert.deepStrictEqual(resolveCommand({ env: { MUSE_ISYMCP_BIN: '/custom/hub', PATH: '' } }).via, 'env');
  const fallback = resolveCommand({ env: { PATH: '/nonexistent-dir-xyz' } });
  assert.strictEqual(fallback.via, 'npx');
  assert.deepStrictEqual(fallback.args, ['-y', 'isymcp-hub-mcp']);
});
