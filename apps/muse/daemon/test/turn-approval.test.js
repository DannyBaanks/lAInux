'use strict';

// Turn approval: one "yes" answers consent for the burst — reads outside the
// granted folders, writes/shell with no grant, and the IsyMCP connector —
// while ISySentinel keeps denying credential paths and anything outside $HOME.
// The gate-level test at the end covers the real bug: an operator-approved
// turn must stop the per-call dialogs for sub-agents.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TurnApproval, COVERED_ACTIONS } = require('../lib/turn-approval');
const { createCommandRegistry } = require('../lib/commands');
const { WorkspaceAuthority } = require('../lib/workspace-authority');
const { ReceiptLog } = require('../lib/receipts');

const quiet = { log() {}, error() {} };
const CONSENT = [
  'no explicit workspace grant',
  'filesystem target is outside granted paths',
  'fresh request-bound approval is required',
];

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-turn-'));
  return path.join(dir, 'turn.json');
}

function authorityReturning(reason) {
  return { evaluate: () => ({ allowed: false, reason, digest: 'x'.repeat(64) }) };
}

test('wouldCover: every consent reason is covered for every listed action', () => {
  const turn = new TurnApproval({ file: tempFile() });
  for (const reason of CONSENT) {
    for (const actionId of COVERED_ACTIONS) {
      assert.equal(turn.wouldCover({ actionId }, authorityReturning(reason)), true, `${actionId} / ${reason}`);
    }
  }
  // the sub-agent calls that caused the per-call dialogs are on the list
  assert.ok(COVERED_ACTIONS.has('connector.isymcp'));
  assert.ok(COVERED_ACTIONS.has('workspace.files.read'));
});

test('wouldCover: denied reasons, unknown actions and a throwing authority are never covered', () => {
  const turn = new TurnApproval({ file: tempFile() });
  assert.equal(turn.wouldCover({ actionId: 'workspace.files.write' }, authorityReturning('authority is locked')), false);
  assert.equal(turn.wouldCover({ actionId: 'node.ping' }, authorityReturning(CONSENT[2])), false);
  const boom = { evaluate: () => { throw new Error('boom'); } };
  assert.equal(turn.wouldCover({ actionId: 'workspace.files.write' }, boom), false);
});

test('covers: needs an active window; only an operator can enable it', () => {
  const turn = new TurnApproval({ file: tempFile() });
  const request = { actionId: 'connector.isymcp' };
  assert.equal(turn.covers(request, authorityReturning(CONSENT[2])), false);
  assert.throws(() => turn.enable('model'));
  turn.enable('desktop');
  assert.equal(turn.status().active, true);
  assert.equal(turn.covers(request, authorityReturning(CONSENT[2])), true);
  turn.disable();
  assert.equal(turn.status().active, false);
});

test('a malformed or expired file means off', () => {
  const file = tempFile();
  fs.writeFileSync(file, '{ not json');
  const turn = new TurnApproval({ file });
  assert.equal(turn.status().active, false);
  assert.equal(turn.covers({ actionId: 'workspace.files.write' }, authorityReturning(CONSENT[2])), false);
  fs.writeFileSync(file, JSON.stringify({ until: new Date(Date.now() - 1000).toISOString(), set_by: 'desktop' }));
  assert.equal(turn.status().active, false);
});

test('touch renews the window and counts the covered actions', () => {
  const file = tempFile();
  let now = Date.now();
  const turn = new TurnApproval({ file, now: () => now });
  turn.enable('desktop');
  const first = turn.status();
  now += 1000;
  turn.touch();
  const second = turn.status();
  assert.equal(second.actions, first.actions + 1);
  assert.ok(Date.parse(second.until) > Date.parse(first.until));
});

test('gate: an active turn answers an outside-grant read without a dialog', async (context) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'muse-turn-gate-')));
  context.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'home');
  fs.mkdirSync(path.join(root, 'Docs'), { recursive: true });
  const file = path.join(root, 'Docs', 'a.txt');
  fs.writeFileSync(file, 'hola');

  const authority = new WorkspaceAuthority({ root, stateDirectory: path.join(base, 'state') });
  const receipts = new ReceiptLog({ file: path.join(base, 'state', 'receipts', 'r.jsonl') });
  const turn = new TurnApproval({ file: path.join(base, 'turn.json') });
  const asked = [];
  const registry = createCommandRegistry({
    approve: async (request) => { asked.push(request); return false; },
    authority, receipts, turn, logger: quiet,
  });

  // No grant, no turn: the operator is asked once and says no.
  const denied = await registry.invoke('files.read', { path: file });
  assert.equal(denied.error_code, 'permission_denied');
  assert.equal(asked.length, 1);

  // Turn on: the same read (outside every grant) passes without a dialog.
  turn.enable('desktop');
  const ok = await registry.invoke('files.read', { path: file });
  assert.equal(ok.content, 'hola');
  assert.equal(asked.length, 1, 'the turn answered; no second dialog');
});
