'use strict';

// The guardian's one job, and the bug that made it a no-op.
//
// First version bailed out on `if (!state.active) return`. But status()
// evaluates the expiry on read, so an EXPIRED file already reports
// active:false — the guardian returned on exactly the case it exists for.
// Caught by a live test (clock-jumped file survived a full cycle untouched).
//
// These tests pin the distinction the guardian needs:
//   readRaw() === null   → no file, nothing to clean
//   readRaw() with a past `until` → expired file, MUST be cleared
//   readRaw() with a future `until` → live window, MUST NOT be touched
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FlowMode } = require('../lib/flow');

function tempFlow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-guard-'));
  return { dir, file: path.join(dir, 'flow.json') };
}

// The guardian's decision, extracted so it can be tested without a browser.
function guardianDecision(flow, now = Date.now()) {
  const raw = flow.readRaw();
  if (!raw) return 'nothing';
  const until = Date.parse(raw.until);
  if (Number.isFinite(until) && until - now > 0) return 'live';
  return 'clear';
}

test('readRaw: no file means null (status() says the same, for a different reason)', () => {
  const { file } = tempFlow();
  const flow = new FlowMode({ file });
  assert.strictEqual(flow.readRaw(), null);
  assert.strictEqual(flow.status().active, false);
});

test('readRaw: an expired file is still readable (this is the whole point)', () => {
  const { file } = tempFlow();
  let now = Date.now();
  const flow = new FlowMode({ file, now: () => now });
  flow.enable(1, 'desktop', 'all', 'total');
  now += 2 * 60 * 1000; // window lapsed
  // status() folds it into "inactive"...
  assert.strictEqual(flow.status().active, false);
  // ...but readRaw still shows the stale file.
  assert.ok(flow.readRaw(), 'the expired file must remain visible to the guardian');
  assert.strictEqual(guardianDecision(flow, now), 'clear');
});

test('readRaw: malformed, linked or foreign files are not trusted', () => {
  const { dir, file } = tempFlow();
  const flow = new FlowMode({ file });
  fs.writeFileSync(file, '{ roto');
  assert.strictEqual(flow.readRaw(), null);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.strictEqual(flow.readRaw(), null);
});

test('guardian: a live window is left alone (it must never shorten consent)', () => {
  const { file } = tempFlow();
  const flow = new FlowMode({ file });
  flow.enable(120, 'desktop', 'all', 'total');
  assert.strictEqual(guardianDecision(flow), 'live');
  assert.strictEqual(flow.status().active, true, 'and it is still active');
});

test('guardian: clearing an expired window turns the preference off too', () => {
  const { FlowPreference } = require('../lib/flow');
  const { file } = tempFlow();
  const prefFile = path.join(path.dirname(file), 'flow-preference.json');
  let now = Date.now();
  const flow = new FlowMode({ file, now: () => now });
  const pref = new FlowPreference({ file: prefFile, now: () => now });
  flow.enable(1, 'desktop', 'all', 'total');
  pref.remember(true, { minutes: 1, mode: 'total' });
  now += 2 * 60 * 1000;

  assert.strictEqual(guardianDecision(flow, now), 'clear');
  flow.disable();
  pref.remember(false, { minutes: 120, mode: 'total' });

  assert.strictEqual(flow.readRaw(), null, 'the stale file is gone');
  assert.deepStrictEqual(pref.planRestore(), { restore: false, reason: 'off' },
    'and the next start will not resurrect what the guardian cleared');
});
