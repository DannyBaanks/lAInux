// Runs inside the vendor WorkBuddyAI.exe (a disposable patched copy) under
// Wine, as the `main` of the mini asar built by at_rest_dump.py.
//
// `electron.workbuddyStorage` is Tencent's custom V8 API; stock Linux Electron
// does not have it, which is exactly the API the Linux port has to reimplement.
// The API surface observed on 5.11.7: loggerGet, createCipher, createDecipher.
// Here only loggerGet() is needed: it returns the at-rest build material as a
// JSON string, which is written to C:\wb_keydump.json (the Wine prefix's
// drive_c) for the recipe to validate against its pins.
const el = require('electron');
const fs = require('fs');
const out = { hasApi: typeof el.workbuddyStorage, keys: null, loggerType: null, logger: null, err: null };
function snap(tag) {
  try {
    out.keys = Object.keys(el.workbuddyStorage || {});
    const v = el.workbuddyStorage.loggerGet();
    out.loggerType = typeof v;
    out.logger = typeof v === 'string' ? v : JSON.stringify(v);
  } catch (e) { out.err = String(e && e.stack).slice(0, 900); }
  try { fs.writeFileSync('C:\\wb_keydump.json', JSON.stringify(out, null, 1)); } catch (e) {}
  if (tag !== 'boot') { try { el.app.exit(0); } catch (e) {} }
  if (tag === 'ready' || tag === 'timeout') process.exit(0);
}
snap('boot');
try { el.app.whenReady().then(() => snap('ready')).catch(() => process.exit(0)); } catch (e) { process.exit(0); }
setTimeout(() => snap('timeout'), 20000);
