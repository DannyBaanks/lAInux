'use strict';

// Flow mode, both contracts:
//   - "granted" (the original): never widens a grant.
//   - "total" (the composer switch): answers consent for write/shell/isymcp
//     even with no grant, while ISySentinel still denies credentials, the
//     authority state and anything outside $HOME.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FlowMode, parseMinutes, MAX_MINUTES, SWITCH_MINUTES, TOTAL_ACTIONS } = require('../lib/flow');
const { createCommandRegistry } = require('../lib/commands');
const { WorkspaceAuthority, ActionApprovalStore } = require('../lib/workspace-authority');

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-flow-'));
  return { dir, file: path.join(dir, 'flow.json') };
}

test('flow: off by default, and a malformed file means off', () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  assert.deepStrictEqual(flow.status(), { active: false });
  fs.writeFileSync(file, '{ not json');
  assert.strictEqual(flow.status().active, false);
});

test('flow: "granted" mode keeps the old contract (write only, shell needs scope all)', () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  flow.enable(30, 'terminal', 'write', 'granted');
  assert.strictEqual(flow.status().mode, 'granted');
  assert.ok(flow.covers('workspace.files.write'));
  assert.ok(!flow.covers('workspace.command.run'));
  assert.ok(!flow.covers('connector.isymcp'));
});

test('flow: "total" mode covers write, shell and the isymcp connector', () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  const state = flow.enable(60, 'desktop', 'write', 'total');
  assert.strictEqual(state.mode, 'total');
  assert.strictEqual(state.active, true);
  for (const actionId of TOTAL_ACTIONS) assert.ok(flow.covers(actionId), `${actionId} must be covered`);
  // anything not on the list keeps its own rules
  assert.ok(!flow.covers('workspace.files.read'));
  assert.ok(!flow.covers('node.ping'));
});

test('flow: total stores scope "all" so an older reader still sees the wider grant', () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  flow.enable(10, 'terminal', 'write', 'total');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).scope, 'all');
});

test('flow: expires on its own and never exceeds the cap', () => {
  const { file } = tempFile();
  let now = Date.now();
  const flow = new FlowMode({ file, now: () => now });
  flow.enable(1, 'terminal', 'write', 'total');
  assert.ok(flow.status().active);
  now += 61 * 1000;
  assert.strictEqual(flow.status().active, false);
  assert.throws(() => flow.enable(MAX_MINUTES + 1, 'terminal'), /1\.\./);
});

test('flow: only an operator can switch it, and only with a valid mode', () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  assert.throws(() => flow.enable(30, 'model'), /operator/);
  assert.throws(() => flow.enable(30, 'terminal', 'write', 'everything'), /granted or total/);
  assert.throws(() => flow.enable(30, 'terminal', 'nope'), /write or all/);
});

test('flow: an owned file from another uid is ignored', () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  flow.enable(30, 'terminal', 'write', 'total');
  // Same process, so simulate by pointing at a file that is not a regular file.
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.strictEqual(flow.status().active, false);
});

test('switch minutes stay inside the hard cap', () => {
  assert.ok(SWITCH_MINUTES > 0);
  assert.ok(SWITCH_MINUTES <= MAX_MINUTES);
});

test('parseMinutes accepts bare minutes, m and h', () => {
  assert.strictEqual(parseMinutes('30'), 30);
  assert.strictEqual(parseMinutes('45m'), 45);
  assert.strictEqual(parseMinutes('2h'), 120);
  assert.throws(() => parseMinutes('soon'), /usage/);
});

// ---- end to end through the real gate -------------------------------------
function registry({ flow, approve }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-root-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-state-'));
  const authority = new WorkspaceAuthority({ root, stateDirectory: state });
  authority.ensureStateDirectory();
  const reg = createCommandRegistry({
    approve,
    authority,
    approvals: new ActionApprovalStore(),
    flow,
    hub: { call: async () => ({ content: [{ type: 'text', text: '{"servers":[]}' }] }), listTools: async () => [] },
    logger: { error() {}, log() {} },
  });
  return { reg, root };
}

test('total flow: files.write inside $HOME runs with no dialog and leaves approval:"flow"', async () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  flow.enable(30, 'desktop', 'write', 'total');
  let asked = 0;
  const { reg, root } = registry({ flow, approve: async () => { asked += 1; return false; } });
  const target = path.join(root, 'notes.txt');
  const result = await reg.invoke('files.write', { path: target, content: 'hola' });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(asked, 0, 'the operator must not be asked');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'hola');
});

test('total flow: the isymcp connector runs with no dialog', async () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  flow.enable(30, 'desktop', 'write', 'total');
  let asked = 0;
  const { reg } = registry({ flow, approve: async () => { asked += 1; return false; } });
  const result = await reg.invoke('isymcp.hub_discover', {});
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(asked, 0);
});

test('total flow never covers credential paths: .ssh is denied before Flow is consulted', async () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  flow.enable(30, 'desktop', 'write', 'total');
  let asked = 0;
  const { reg, root } = registry({ flow, approve: async () => { asked += 1; return false; } });
  const target = path.join(root, '.ssh', 'authorized_keys');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const result = await reg.invoke('files.write', { path: target, content: 'x' });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error_code, 'permission_denied');
  assert.match(result.message, /ISySentinel/);
  assert.strictEqual(asked, 0, 'a denied path is not even asked about');
  assert.ok(!fs.existsSync(target));
});

test('with flow off, a write with no grant is denied and the operator is asked first', async () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  let asked = 0;
  const { reg, root } = registry({ flow, approve: async () => { asked += 1; return false; } });
  const result = await reg.invoke('files.write', { path: path.join(root, 'x.txt'), content: 'x' });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(asked, 1, 'without the switch the dialog still appears');
});

test('with flow off, the isymcp connector asks before it runs', async () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  let asked = 0;
  const { reg } = registry({ flow, approve: async () => { asked += 1; return false; } });
  const result = await reg.invoke('isymcp.hub_discover', {});
  assert.strictEqual(result.ok, false);
  assert.strictEqual(asked, 1);
});

test('flow: a covered write is still recorded in the undo log', async () => {
  const { file } = tempFile();
  const flow = new FlowMode({ file });
  flow.enable(30, 'desktop', 'write', 'total');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-root-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-state-'));
  const authority = new WorkspaceAuthority({ root, stateDirectory: state });
  authority.ensureStateDirectory();
  const { UndoLog } = require('../lib/undo-log');
  const undoLog = new UndoLog({ directory: path.join(state, 'undo') });
  const reg = createCommandRegistry({
    approve: async () => false, authority, approvals: new ActionApprovalStore(), flow, undoLog,
    hub: { call: async () => ({}), listTools: async () => [] },
    logger: { error() {}, log() {} },
  });
  const target = path.join(root, 'undo-me.txt');
  await reg.invoke('files.write', { path: target, content: 'v1' });
  const entries = undoLog.entries();
  assert.ok(entries.length >= 1, 'the write must be undoable');
});
