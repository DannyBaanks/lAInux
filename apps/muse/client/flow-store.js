'use strict';

// Routine store for the Flow picker: the profile's flows.json is the single
// source of truth. The repo's client/flows.json is only a first-run template
// that is copied into the profile the first time the shell starts.
//
// Used from the Electron main process (main.js) — never from the page. The
// page talks to it through the local broker (flow.list / flow.save), so every
// write goes through validateFlows() and lands atomically (tmp + rename).
const fs = require('node:fs');
const path = require('node:path');
const { validateFlows, mergeRoutines } = require('./flow-inject');

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

class FlowStore {
  constructor({ profileDir, templateFile }) {
    this.file = path.join(profileDir, 'flows.json');
    this.templateFile = templateFile || null;
  }

  // The routines the picker shows: the profile file once it exists, else the
  // template. Never throws: a broken file falls back to the template with a
  // warning, exactly like the old readJsonSafe() behaviour.
  load() {
    const data = readJsonSafe(this.file);
    if (data) {
      const v = validateFlows({ routines: Array.isArray(data.routines) ? data.routines : [] });
      if (!v.ok) console.warn('[muse-flow] flows.json del perfil inválido, se ignora:', v.errors);
      else return { routines: data.routines, source: 'profile', file: this.file };
    }
    const tpl = this.templateFile ? readJsonSafe(this.templateFile) : null;
    const routines = tpl && Array.isArray(tpl.routines) ? tpl.routines : [];
    return { routines, source: 'template', file: this.file };
  }

  // Make sure the profile has its own copy so Muse (or the user) can edit it.
  // Idempotent; returns true when the file was created.
  ensure() {
    if (fs.existsSync(this.file)) return false;
    const current = this.load();
    return this.write(current.routines);
  }

  // Validate + write atomically. Returns { ok, errors?, routines? }.
  save(routines) {
    const v = validateFlows({ routines });
    if (!v.ok) return { ok: false, errors: v.errors };
    const merged = mergeRoutines([], routines);
    const ok = this.write(merged);
    return ok ? { ok: true, routines: merged } : { ok: false, errors: ['no se pudo escribir flows.json'] };
  }

  // Add or replace one routine (same id = replace). Returns { ok, errors?, routines? }.
  upsert(routine) {
    const current = this.load().routines;
    return this.save(mergeRoutines(current, [routine]));
  }

  remove(id) {
    const current = this.load().routines;
    const next = current.filter((r) => r && r.id !== id);
    if (next.length === current.length) return { ok: false, errors: ['no existe la rutina: ' + id] };
    return this.save(next);
  }

  // Put the template back (the user's edits are lost on purpose).
  reset() {
    const tpl = this.templateFile ? readJsonSafe(this.templateFile) : null;
    return this.save(tpl && Array.isArray(tpl.routines) ? tpl.routines : []);
  }

  write(routines) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = this.file + '.tmp-' + process.pid + '-' + Date.now();
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, routines }, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      return true;
    } catch (error) {
      console.error('[muse-flow] no se pudo guardar flows.json:', error.message);
      return false;
    }
  }
}

module.exports = { FlowStore };
