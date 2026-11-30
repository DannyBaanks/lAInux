# WorkBuddy AI — Linux port

**Target:** WorkBuddy AI (Tencent), v5.11.7 build 525fde10, Windows x64 NSIS 3.11.
**App identity:** `@genie/workbuddy-desktop` 5.11.7, author *Tencent Technology (Shenzhen)*, endpoints `workbuddy.ai` / `codebuddy.ai` / `copilot.tencent.com`. It is the WorkBuddy-branded build of **CodeBuddy**.
**Status 2026-11-29: PARTIAL.** The shell boots on Linux and the main window renders; the agent CLI runs under Linux node. The app still warns *"Workbuddy failed to load a critical component"* because its credential bootstrap cannot produce key material (§ Open).

## Recipe

```bash
./transmute.sh workbuddy verify  [installer.exe]   # pinned hash + size
./transmute.sh workbuddy inspect [installer.exe]   # verify + wine extract + payload map
./transmute.sh workbuddy stage   [installer.exe]   # assemble a runnable staging tree
./transmute.sh workbuddy shims                     # write buddy / buddycn (see below)
```

No fetch verb: the download page hands out the artifact from a JS-driven route with no stable public URL, so the installer is supplied by the user (same policy as Manus and Muse).

## Payload map (5.11.7, win-x64)

| Item | Value |
|---|---|
| Installer | 512 053 776 B, sha256 `bc55e024…` |
| Electron | 37.10.3 (`resources/version` = `37.10.3-43`) |
| `resources/app.asar` | 172 752 948 B, sha256 `4a7f84a0…` |
| App entry | `main/index.js` (363 KB) + `main/main-bootstrap.js` (981 KB) |
| Bundled node | `resources/vendor/node.zip` → node **v22.22.2** win-x64 |
| Bundled vendor | `PortableGit/`, `python/` (win), `genie-trash/`, `slidep.tar.gz` (63 MB) |
| Agent CLI | `app/cli/` = `@genie/agent-cli` **2.176.0** (`bin/codebuddy`, `builtin/`, `vendor/`) |
| Manifest | `resources/install-manifest.json` — 118 file paths, **no hashes** (presence list for `RepairApp.exe`) |
| User data | `~/.workbuddy-ai/` (binaries, cache, logs, local_storage) |
| Window class | `WM_CLASS(STRING) = "workbuddy ai", "WorkBuddy AI"` |

## What already works on Linux

- Electron 37.10.3 + the untouched `app.asar` boots; the main window renders
  *"Work Less, Deliver More"* with **Sign In** (1440×900, menu Edit/Window/Help/About).
- `[NetProxy] resolveTrustedCAs: bundled=146 system=362 merged=267` — TLS works.
- The app's own startup log reports `platform=linux arch=x64 electron=37.10.3`,
  `first_interactive_ms≈2.2 s` — no hang, no crash.
- The vendor system is platform-aware and **skips cleanly** instead of crashing:
  `PortableGit: skipped (platform linux not in [win32])`, same for `node` and `python`.
- The bundled agent CLI **runs under Linux node**: `node app/cli/bin/codebuddy --version` → `2.176.0`.

## The "critical component" — what it actually is

Two separate things wear that label; the second one is the live blocker.

1. **Agent CLI detection.** `detectInstalledCodeBuddyVariants()` checks `which buddy` /
   `which buddycn` on Linux (Windows: `CodeBuddy.exe`, macOS: bundle id). With no
   shim it logs `detected variants on linux: [none]`. `workbuddy shims` fixes that:
   with the shims on `PATH` the log becomes
   `detected variants on linux: [international, cn]`.
2. **Credential bootstrap.** The renderer banner is
   `errorBanner.credentialBootstrapFailed`, emitted from
   `main/cli-prewarm-pool.js`, and `~/.workbuddy-ai/logs/main.log` says:

   ```
   [CredentialBootstrap] main bootstrap created
     {"policy":"fields","symmetricAvailable":false,
      "symmetricUnavailableCategory":"invalid-key",
      "asymmetricMaterialAvailable":false,
      "asymmetricUnavailableCategory":"invalid-key"}
   ```

   `~/.workbuddy-ai/logs/AppStartup.log` agrees: `Phase: credential protection unavailable`.
   The app is also still `userId=unknown` (nobody has signed in), so it is not
   established whether the keys are created at install time on Windows, at first
   sign-in, or through a device-bound store that has no Linux backend.

## Open

| Gap | Evidence | Next step |
|---|---|---|
| Credential bootstrap (`invalid-key`) | `main.log` above; banner in the window | sign in on this machine and re-read the log: if the keys appear, it is a sign-in-time artefact; if not, map the key store in `@genie/agent-harness/cli/dist-server` (`missing-key`, `invalid-key`, `safe-storage`, `mode-mismatch` categories) |
| `slidep` | `[slidep] no slidep archive for linux-x64, skipping`; the build manifest hardcodes `darwin-arm64`, `darwin-x64`, `win32-x64` only | add a `linux-x64` entry + repack `vendor/slidep.tar.gz` (slidep is plain JS) |
| Agent CLI natives | `cli/bin/native/win32-*/job-object.node`, `@lydell/node-pty-win32-x64`, `koffi/build/koffi/win32_x64`, `vendor/ripgrep/x64-win32/rg.exe`, `vendor/genie-trash/win32-x64.exe` | Linux siblings at matching versions (`@lydell/node-pty-linux-x64`, koffi linux, ripgrep linux) |
| Agent sandbox | `cli/vendor/sandbox/5.11.4/*` = Tencent TSBX (`sandbox-cli.exe`, `tsbx*.dll`, `betterleaks.exe`) | Windows-only; needs a Linux sandbox (bwrap/landlock) or a no-sandbox fallback |
| Bundled runtimes | `vendor/node.zip`, `vendor/PortableGit`, `vendor/python` are win builds and skipped by design on Linux | use the system git/python and the staged Linux node 22.22.2 |

## Notes

- The payload carries no runtime integrity check: `install-manifest.json` lists
  paths only, so swapping binaries does not trip a hash gate. `RepairApp.exe` would
  restore Windows files, so do not run it on a ported tree.
- `resources/vendor/slidep.tar.gz` is platform-neutral JS (`slidep/dist`,
  `slidep/node_modules`); it is skipped only because the build manifest has no
  `linux-x64` key.
