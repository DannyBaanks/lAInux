'use strict';

// Flow mode: the operator's "stop asking" switch.
//
// Two modes, and the difference is the whole safety story:
//
//   scope "write" (legacy default) — covers files.write/files.mkdir only, and
//     only where the folder is ALREADY granted. It never widens a grant.
//   scope "all" — still only files.write/files.mkdir.
//   mode  "total" — the iPhone-style switch Danny asked for: it supplies
//     consent for write, shell.exec AND the IsyMCP connector even where no
//     grant exists, so the agent stops asking mid-task.
//
// What "total" does NOT do: it never touches what ISySentinel denies on its
// own. Credential paths (.ssh, .gnupg, .aws, .password-store), the Muse
// profile, the Trash and the authority state directory stay denied — the gate
// prechecks the sentinel before it ever asks, so a total flow simply never
// gets the chance to answer those. It also cannot widen the workspace root:
// everything still has to resolve inside $HOME.
//
// Every action covered by Flow still writes EXECUTE/RETURN receipts with
// `approval: "flow"` and still lands in the undo log, so a flowed write or
// shell command can be reverted. The switch is the operator's alone:
// the desktop switch, the terminal (`muse-node flow on --total 2h`) or the
// paired private Telegram chat. The state file lives in the protected
// authority directory, out of reach of files.*. It expires on its own; a
// malformed file means "off".

const fs = require('node:fs');
const path = require('node:path');

const MAX_MINUTES = 8 * 60;
const MODES = Object.freeze(['granted', 'total']);
const OPERATORS = Object.freeze(['terminal', 'telegram', 'desktop', 'isytron-link']);

// Actions "total" may answer for. Anything not listed here keeps its own
// rules — adding an entry is a deliberate act, not a side effect.
const TOTAL_ACTIONS = Object.freeze([
  'workspace.files.write',
  'workspace.command.run',
  'connector.isymcp',
]);

class FlowMode {
  constructor({ file, now = () => Date.now() }) {
    this.file = file;
    this.now = now;
  }

  status() {
    let value;
    try {
      const info = fs.lstatSync(this.file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return { active: false };
      if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return { active: false };
      value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return { active: false };
    }
    const until = Date.parse(value?.until);
    if (!Number.isFinite(until) || until <= this.now() || until - this.now() > MAX_MINUTES * 60000 + 60000) return { active: false };
    const scope = value.scope === 'all' ? 'all' : 'write';
    const mode = value.mode === 'total' ? 'total' : 'granted';
    return {
      active: true,
      mode,
      scope,
      until: new Date(until).toISOString(),
      setBy: String(value.set_by ?? ''),
      setAt: typeof value.set_at === 'string' ? value.set_at : null,
      remainingMs: until - this.now(),
    };
  }

  // True when Flow answers consent for this action. In "total" mode that
  // includes actions with no grant at all; in "granted" mode it stays the old
  // behaviour (write always, shell only with scope "all").
  covers(actionId) {
    const state = this.status();
    if (!state.active) return false;
    if (state.mode === 'total') return TOTAL_ACTIONS.includes(actionId);
    if (actionId === 'workspace.files.write') return true;
    return actionId === 'workspace.command.run' && state.scope === 'all';
  }

  enable(minutes, setBy, scope = 'write', mode = 'granted') {
    if (!['write', 'all'].includes(scope)) throw new Error('Flow scope is write or all');
    if (!MODES.includes(mode)) throw new Error('Flow mode is granted or total');
    const value = Math.round(Number(minutes));
    if (!Number.isFinite(value) || value < 1 || value > MAX_MINUTES) throw new Error(`Flow lasts 1..${MAX_MINUTES} minutes`);
    if (!OPERATORS.includes(setBy)) throw new Error('Flow can only be enabled by the operator');
    // "total" is strictly wider than any scope, so storing scope "all" with it
    // keeps the old reader honest if an older build ever sees this file.
    const storedScope = mode === 'total' ? 'all' : scope;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const until = new Date(this.now() + value * 60000).toISOString();
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({
      until, scope: storedScope, mode, set_by: setBy, set_at: new Date(this.now()).toISOString(),
    }), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    return this.status();
  }

  disable() {
    try { fs.unlinkSync(this.file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { active: false };
  }
}

function parseMinutes(text) {
  const match = /^(\d+)\s*(m|min|h)?$/i.exec(String(text ?? '30').trim());
  if (!match) throw new Error('usage: 30, 30m, 2h');
  return Number(match[1]) * (match[2]?.toLowerCase() === 'h' ? 60 : 1);
}

// The switch has no "forever": an unattended machine with approvals disabled
// is exactly what this cap exists to prevent.
const SWITCH_MINUTES = 120;

module.exports = { FlowMode, parseMinutes, MAX_MINUTES, MODES, TOTAL_ACTIONS, SWITCH_MINUTES };
