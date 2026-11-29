'use strict';

// The remembered switch position (FlowPreference).
//
// Two things are stored and keeping them apart is the design:
//   flow.json        the LIVE switch (scope + absolute expiry) — vanishes when
//                    it lapses.
//   flow-preference  the INTENT ("he wants it on", for how long, since when) —
//                    outlives the window so the next start can bring it back.
//
// What is asserted here is mostly the *negative* space, because that is where
// a "remember my approval" feature goes wrong: it must not re-arm forever, it
// must not re-arm after a long absence, it must not resurrect a switch Danny
// turned off, and it must never push an active window's expiry forward.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  FlowPreference, FlowMode, MAX_RESTORE_AGE_MS, SWITCH_MINUTES,
} = require('../lib/flow');

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-pref-'));
  return {
    dir,
    preferenceFile: path.join(dir, 'flow-preference.json'),
    flowFile: path.join(dir, 'flow.json'),
  };
}

test('preference: absent means nothing to restore', () => {
  const { preferenceFile } = temp();
  const pref = new FlowPreference({ file: preferenceFile });
  assert.strictEqual(pref.read(), null);
  assert.deepStrictEqual(pref.planRestore(), { restore: false, reason: 'absent' });
});

test('preference: turning it on is remembered with the window and the mode', () => {
  const { preferenceFile } = temp();
  const pref = new FlowPreference({ file: preferenceFile });
  const saved = pref.remember(true, { minutes: 45, mode: 'total' });
  assert.strictEqual(saved.enabled, true);
  assert.strictEqual(saved.minutes, 45);
  assert.strictEqual(saved.mode, 'total');
  // File is private.
  const mode = fs.statSync(preferenceFile).mode & 0o777;
  assert.strictEqual(mode, 0o600);
});

test('preference: turning it OFF is remembered too, so it does not come back', () => {
  const { preferenceFile } = temp();
  const pref = new FlowPreference({ file: preferenceFile });
  pref.remember(true);
  pref.remember(false);
  assert.deepStrictEqual(pref.planRestore(), { restore: false, reason: 'off' });
});

test('preference: a recent ON is restored with the same window', () => {
  const { preferenceFile } = temp();
  let now = Date.now();
  const pref = new FlowPreference({ file: preferenceFile, now: () => now });
  pref.remember(true, { minutes: 90, mode: 'total' });
  now += 60 * 1000; // one minute shut
  const plan = pref.planRestore();
  assert.strictEqual(plan.restore, true);
  assert.strictEqual(plan.minutes, 90);
  assert.strictEqual(plan.mode, 'total');
});

test('preference: a stale ON is NOT restored, and is rewritten as off', () => {
  const { preferenceFile } = temp();
  let now = Date.now();
  const pref = new FlowPreference({ file: preferenceFile, now: () => now });
  pref.remember(true, { minutes: 120, mode: 'total' });
  now += MAX_RESTORE_AGE_MS + 1000; // closed for too long
  const plan = pref.planRestore();
  assert.deepStrictEqual(plan, { restore: false, reason: 'expired' });
  // It must not resurface on the following start either.
  assert.strictEqual(pref.read().enabled, false);
  assert.deepStrictEqual(pref.planRestore(), { restore: false, reason: 'off' });
});

test('preference: an already-active switch is never re-armed (no free extension)', () => {
  const { preferenceFile } = temp();
  const pref = new FlowPreference({ file: preferenceFile });
  pref.remember(true, { minutes: 30 });
  assert.deepStrictEqual(pref.planRestore({ hasLiveSwitch: true }), { restore: false, reason: 'already-active' });
});

test('preference: a malformed or foreign file is ignored', () => {
  const { preferenceFile } = temp();
  const pref = new FlowPreference({ file: preferenceFile });
  fs.writeFileSync(preferenceFile, '{ roto');
  assert.strictEqual(pref.read(), null);
  assert.deepStrictEqual(pref.planRestore(), { restore: false, reason: 'absent' });
  // A directory where the file should be is not trusted either.
  fs.unlinkSync(preferenceFile);
  fs.mkdirSync(preferenceFile);
  assert.strictEqual(pref.read(), null);
});

test('preference: an out-of-range minutes value falls back to the default window', () => {
  const { preferenceFile } = temp();
  const pref = new FlowPreference({ file: preferenceFile });
  fs.writeFileSync(preferenceFile, JSON.stringify({ enabled: true, minutes: 99999, mode: 'total', saved_at: new Date().toISOString() }));
  const read = pref.read();
  assert.strictEqual(read.minutes, SWITCH_MINUTES);
  assert.strictEqual(pref.planRestore().minutes, SWITCH_MINUTES);
});

test('preference: a saved_at in the future is treated as fresh, not as infinite power', () => {
  const { preferenceFile } = temp();
  const pref = new FlowPreference({ file: preferenceFile });
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  fs.writeFileSync(preferenceFile, JSON.stringify({ enabled: true, minutes: 60, mode: 'total', saved_at: future }));
  const plan = pref.planRestore();
  // It restores, but only for one normal window: the window is what bounds it.
  assert.strictEqual(plan.restore, true);
  assert.strictEqual(plan.minutes, 60);
});

// ---- the restore as the shell performs it --------------------------------
test('restore: the switch comes back for its window and then lapses on its own', () => {
  const { dir, preferenceFile, flowFile } = temp();
  let now = Date.now();
  const pref = new FlowPreference({ file: preferenceFile, now: () => now });
  const flow = new FlowMode({ file: flowFile, now: () => now });

  pref.remember(true, { minutes: 30, mode: 'total' });
  now += 5 * 60 * 1000; // reopen five minutes later

  const plan = pref.planRestore({ hasLiveSwitch: flow.status().active });
  assert.strictEqual(plan.restore, true);
  const restored = flow.enable(plan.minutes, 'desktop', 'all', plan.mode);
  assert.strictEqual(restored.active, true);
  assert.strictEqual(restored.mode, 'total');
  assert.ok(flow.covers('workspace.files.write'));
  assert.ok(flow.covers('connector.isymcp'));

  // Half an hour later it is off: remembering the switch did not make it eternal.
  now += 31 * 60 * 1000;
  assert.strictEqual(flow.status().active, false);
  assert.ok(!flow.covers('workspace.files.write'));
});

test('restore: an explicit OFF wins over an old ON from a previous session', () => {
  const { dir, preferenceFile, flowFile } = temp();
  let now = Date.now();
  const pref = new FlowPreference({ file: preferenceFile, now: () => now });
  pref.remember(true, { minutes: 120 });
  now += 60 * 60 * 1000;
  pref.remember(false); // Danny turned it off an hour later
  now += 60 * 60 * 1000;
  assert.deepStrictEqual(pref.planRestore({ hasLiveSwitch: false }), { restore: false, reason: 'off' });
});
