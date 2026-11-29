'use strict';

// IsyMCP bridge for muse-node: the machine's MCP hub, exposed to Muse as a
// connector.
//
// Muse's own "Conectores" screen is a server-side curated marketplace
// (Settings → Conectores; platform.muse.ai is submit-for-review) with no
// custom-MCP path — docs/PROTOCOL.md §9 says so explicitly. What Muse *does*
// accept is any command a paired node declares in client.register_capabilities
// (verified live: accepted_device_commands 8, rejected_ids []). So the hub
// reaches Muse the same way the filesystem does: as node commands.
//
// This file is only the transport. One stdio child (`isymcp-hub-mcp`), spoken
// to with plain JSON-RPC 2.0 over newline-delimited frames — no SDK, no
// dependencies, matching the rest of the daemon.
//
// Everything it exposes is a *pipe to the hub*: permissions, isolation and the
// hub's own safety invariants stay where they already live. This module never
// reimplements a hub tool, never starts a second hub, and never touches a
// credential store. Authorization for a call happens in the ActionGate, one
// level up, exactly like files.write.
//
// Failure policy: fail closed and stay honest. A missing binary, a broken
// handshake or a timeout returns an explicit error; it never fabricates a
// result and never leaves a half-open child behind.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PROTOCOL_VERSION = '2024-11-05';
const CLIENT_INFO = { name: 'muse-node', version: '1.0.0' };
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;

// The four tools isymcp-hub-mcp@0.1.0 advertises. Declared here so the node's
// capability map is stable even before the child has answered (the gateway
// rejects a capability set that changes shape mid-session).
const TOOLS = Object.freeze([
  {
    id: 'isymcp.hub_discover',
    title: 'IsyMCP · descubrir',
    description: 'Lista los MCP conectados al hub de esta máquina (nombre, estado, número de tools). Con server devuelve el catálogo de ese MCP; con query busca tools por nombre o descripción.',
    tool: 'hub_discover',
  },
  {
    id: 'isymcp.hub_describe',
    title: 'IsyMCP · describir',
    description: 'Devuelve la definición completa (descripción, inputSchema, outputSchema) de una tool de un MCP del hub. Úsalo antes de hub_execute.',
    tool: 'hub_describe',
  },
  {
    id: 'isymcp.hub_execute',
    title: 'IsyMCP · ejecutar',
    description: 'Ejecuta una tool de un MCP del hub con argumentos y devuelve su resultado sin modificar. Los permisos y el aislamiento son los del hub.',
    tool: 'hub_execute',
  },
  {
    id: 'isymcp.agentspipeline',
    title: 'IsyMCP · agentspipeline',
    description: 'Orquestación multi-agente del hub en worktrees aislados: discover, plan, receipt, batonpass, steer, status, resume, verify, integration_receipt. Sus invariantes de seguridad aplican.',
    tool: 'agentspipeline',
  },
]);

class IsyMcpError extends Error {
  constructor(message, code = 'isymcp_error') {
    super(message);
    this.code = code;
  }
}

// Resolve the hub executable without assuming a PATH layout. Order:
//   1. MUSE_ISYMCP_BIN (explicit override, also used by the tests)
//   2. an executable `isymcp-hub-mcp` on PATH (npm global / npx shim)
//   3. `npx -y isymcp-hub-mcp` (published package, like AutoClaw's own line)
// Returns { command, args, via } ready for spawn().
function resolveCommand({ env = process.env } = {}) {
  if (env.MUSE_ISYMCP_BIN) return { command: env.MUSE_ISYMCP_BIN, args: [], via: 'env' };
  const name = 'isymcp-hub-mcp';
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    // A directory listing is not a shim: only an executable file counts. The
    // first PATH entry is often a bundled tool dir that never had the binary.
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
    } catch { continue; }
    return { command: candidate, args: [], via: 'path' };
  }
  return { command: 'npx', args: ['-y', name], via: 'npx' };
}

// Newline-delimited JSON-RPC reader: the hub answers one JSON object per line
// and may interleave server→client notifications, so frames are matched by id.
class LineReader {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buffer = '';
    this.closed = false;
  }

  push(chunk) {
    if (this.closed) return;
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.buffer = '';
      this.onFrame({ __error: new IsyMcpError('isymcp hub sent an oversized frame', 'isymcp_frame_too_large') });
      return;
    }
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; } // a log line, not a frame
      this.onFrame(frame);
    }
  }

  close() { this.closed = true; this.buffer = ''; }
}

// One long-lived child. Started lazily on the first call, restarted if it dies,
// and killed on shutdown. Concurrent calls share the process; each request gets
// its own id and its own timeout.
class HubClient {
  constructor({ spawnImpl = spawn, command = null, cwd = os.homedir(), logger = console, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.spawnImpl = spawnImpl;
    this.command = command;
    this.cwd = cwd;
    this.logger = logger;
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.reader = null;
    this.pending = new Map();
    this.nextId = 1;
    this.starting = null;
    this.serverInfo = null;
    this.lastError = null;
    this.catalog = null;
  }

  describe() {
    const command = this.command || resolveCommand();
    return { command: command.command, args: command.args, via: command.via, running: Boolean(this.child), lastError: this.lastError };
  }

  send(frame) {
    if (!this.child || !this.child.stdin.writable) throw new IsyMcpError('isymcp hub is not running', 'isymcp_not_running');
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  request(method, params = {}, { timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      let id;
      try {
        id = this.nextId++;
        const timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          reject(new IsyMcpError(`isymcp hub timed out after ${timeoutMs}ms: ${method}`, 'isymcp_timeout'));
        }, timeoutMs);
        timer.unref?.();
        this.pending.set(id, { resolve, reject, timer, method });
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        if (id !== undefined) this.pending.delete(id);
        reject(error);
      }
    });
  }

  handleFrame(frame) {
    if (frame.__error) {
      this.lastError = frame.__error.message;
      return;
    }
    if (frame.id === undefined || frame.id === null) return; // notification
    const entry = this.pending.get(frame.id);
    if (!entry) return;
    this.pending.delete(frame.id);
    clearTimeout(entry.timer);
    if (frame.error) {
      entry.reject(new IsyMcpError(frame.error.message || `isymcp ${entry.method} failed`, 'isymcp_error'));
      return;
    }
    entry.resolve(frame.result);
  }

  failAll(error) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  start() {
    if (this.starting) return this.starting;
    const command = this.command || resolveCommand();
    this.starting = new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnImpl(command.command, command.args, {
          cwd: this.cwd,
          env: { ...process.env, ISYMCP_CLIENT: 'muse-node' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        this.starting = null;
        reject(new IsyMcpError(`isymcp hub could not start: ${error.message}`, 'isymcp_spawn_failed'));
        return;
      }
      this.child = child;
      this.reader = new LineReader((frame) => this.handleFrame(frame));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this.reader.push(chunk));
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          const text = String(chunk).trim();
          if (text) this.logger.error(`[muse-isymcp] ${text}`);
        });
      }
      child.on('error', (error) => {
        this.lastError = error.message;
        this.failAll(new IsyMcpError(`isymcp hub child error: ${error.message}`, 'isymcp_child_error'));
        this.dispose();
        reject(new IsyMcpError(`isymcp hub could not start: ${error.message}`, 'isymcp_spawn_failed'));
      });
      child.on('exit', (code, signal) => {
        const reason = `isymcp hub exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`;
        this.lastError = reason;
        if (code !== 0) this.logger.error(`[muse-isymcp] ${reason}`);
        this.failAll(new IsyMcpError(reason, 'isymcp_exited'));
        this.dispose();
      });
      // Handshake, then cache the catalog so the UI can show counts without
      // paying for a round-trip every time the menu opens.
      this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      }).then((init) => {
        try { this.send({ jsonrpc: '2.0', method: 'notifications/initialized' }); } catch { /* child died */ }
        this.serverInfo = init?.serverInfo ?? null;
        return this.request('tools/list', {});
      }).then((listed) => {
        this.catalog = Array.isArray(listed?.tools) ? listed.tools : [];
        resolve({ serverInfo: this.serverInfo, tools: this.catalog });
      }).catch((error) => {
        this.starting = null;
        this.dispose();
        reject(error);
      });
    });
    return this.starting;
  }

  // The tool names the hub actually advertises. Intersected with ours on call
  // so a hub-side rename degrades into a clear "unknown tool", not a crash.
  async listTools() {
    const started = await this.start();
    return started.tools;
  }

  async call(tool, args = {}, opts = {}) {
    await this.listTools();
    if (!TOOLS.some((t) => t.tool === tool)) {
      throw new IsyMcpError(`unknown isymcp tool: ${tool}`, 'isymcp_unknown_tool');
    }
    const result = await this.request('tools/call', { name: tool, arguments: args ?? {} }, opts);
    const encoded = JSON.stringify(result ?? null);
    // Bounded like everything else the node returns to the gateway: a huge hub
    // payload is truncated with a marker rather than dropped silently.
    if (Buffer.byteLength(encoded) > MAX_RESULT_BYTES) {
      return { isymcp_truncated: true, bytes: Buffer.byteLength(encoded), preview: encoded.slice(0, MAX_RESULT_BYTES) };
    }
    return result;
  }

  dispose() {
    this.starting = null;
    if (this.reader) this.reader.close();
    this.reader = null;
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.stdin.end(); } catch { /* already gone */ }
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
}

// Maps a gateway command id (isymcp.hub_execute) to the hub tool + arguments.
// Throws on a missing required argument instead of letting the hub answer a
// confusing protocol error.
function buildCall(commandId, params = {}) {
  const spec = TOOLS.find((t) => t.id === commandId);
  if (!spec) throw new IsyMcpError(`unknown isymcp command: ${commandId}`, 'isymcp_unknown_tool');
  const args = {};
  if (spec.tool === 'hub_discover') {
    if (params.server !== undefined) args.server = String(params.server);
    if (params.query !== undefined) args.query = String(params.query);
    if (params.limit !== undefined) args.limit = params.limit;
    if (params.detail !== undefined) args.detail = String(params.detail);
  } else if (spec.tool === 'hub_describe') {
    args.server = String(params.server ?? '');
    args.tool = String(params.tool ?? '');
    if (!args.server || !args.tool) throw new IsyMcpError('hub_describe needs server and tool', 'invalid_argument');
  } else if (spec.tool === 'hub_execute') {
    args.server = String(params.server ?? '');
    args.tool = String(params.tool ?? '');
    args.arguments = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (!args.server || !args.tool) throw new IsyMcpError('hub_execute needs server and tool', 'invalid_argument');
  } else {
    args.action = String(params.action ?? '');
    if (!args.action) throw new IsyMcpError('agentspipeline needs action', 'invalid_argument');
    for (const [key, value] of Object.entries(params)) if (key !== 'action') args[key] = value;
  }
  return { tool: spec.tool, args };
}

// The capability descriptions the gateway receives, in the node's own schema
// vocabulary (shape mirrors commands.js `schema()`).
const optString = (description) => ({ type: 'string', description });

function definitions() {
  return {
    'isymcp.hub_discover': {
      description: 'IsyMCP hub: list the MCP servers connected to this machine (name, state, tool count). With server returns that MCP catalog; with query searches tools by name/description.',
      required: {},
      optional: {
        server: optString('Name of one hub MCP to see its catalog.'),
        query: optString('Words to search in tool names and descriptions.'),
        limit: { type: 'integer', description: 'Max tools returned (1-500).' },
        detail: optString('summary (default) or status (adds pids and errors).'),
      },
      permission_required: ['isymcp'],
      datatype: 'application/json',
      timeout_ms: 60000,
    },
    'isymcp.hub_describe': {
      description: 'IsyMCP hub: full definition (description, inputSchema, outputSchema) of one tool of one hub MCP. Call this before hub_execute.',
      required: { server: optString('Hub MCP name.'), tool: optString('Tool name inside that MCP.') },
      optional: {},
      permission_required: ['isymcp'],
      datatype: 'application/json',
      timeout_ms: 60000,
    },
    'isymcp.hub_execute': {
      description: "IsyMCP hub: run one tool of one hub MCP with arguments and return its result unmodified. Permissions and isolation are the hub's.",
      required: {
        server: optString('Hub MCP name.'),
        tool: optString('Tool name inside that MCP.'),
      },
      optional: { arguments: { type: 'object', description: 'Arguments object matching the schema hub_describe returned.' } },
      permission_required: ['isymcp'],
      datatype: 'application/json',
      timeout_ms: 120000,
    },
    'isymcp.agentspipeline': {
      description: "IsyMCP hub: multi-agent orchestration in isolated worktrees (discover, plan, receipt, batonpass, steer, status, resume, verify, integration_receipt). The hub's safety invariants apply.",
      required: { action: optString('discover | plan | receipt | batonpass | steer | status | resume | verify | integration_receipt') },
      optional: {},
      permission_required: ['isymcp'],
      datatype: 'application/json',
      timeout_ms: 120000,
    },
  };
}

module.exports = {
  HubClient,
  IsyMcpError,
  LineReader,
  TOOLS,
  buildCall,
  definitions,
  resolveCommand,
  PROTOCOL_VERSION,
  DEFAULT_TIMEOUT_MS,
  MAX_RESULT_BYTES,
};
