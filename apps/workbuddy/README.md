# WorkBuddy AI — Linux port

**Target:** WorkBuddy AI (Tencent), v5.11.7 build 525fde10, Windows x64 NSIS 3.11.
**App identity:** `@genie/workbuddy-desktop` 5.11.7, author *Tencent Technology (Shenzhen)*, endpoints `workbuddy.ai` / `codebuddy.ai` / `copilot.tencent.com`. It is the WorkBuddy-branded build of **CodeBuddy**.
**Status 2026-11-30: VERIFIED.** The shell boots on Linux, the main window renders, **sign-in works** (account, plan, credits), and **a real turn completes** — the agent answers in the window (first measured: 32 s, 1.44 credits, conversation status `completed`, cwd in a local repo). The former blocker, the at-rest credential backend, is reimplemented and reproducible at install time (§ The credential backend, solved). Dock icon bound to the app's real `WM_CLASS`.

## Recipe

```bash
./transmute.sh workbuddy install [installer.exe]  # one command: stage + keys + shims
                                                  # + launcher + desktop entry + icons
./transmute.sh workbuddy verify  [installer.exe]  # pinned hash + size
./transmute.sh workbuddy inspect [installer.exe]  # verify + wine extract + payload map
./transmute.sh workbuddy stage   [installer.exe]  # assemble a runnable staging tree
./transmute.sh workbuddy keys    [installer.exe]  # extract the at-rest material (Wine)
./transmute.sh workbuddy shims                    # write buddy / buddycn (see below)
./transmute.sh workbuddy test                     # offline tests (no Wine, no network)
```

`install` requires Wine (the key extraction runs the vendor's own executable once, as a disposable patched copy). No fetch verb: the download page hands out the artifact from a JS-driven route with no stable public URL, so the installer is supplied by the user (same policy as Manus and Muse). The extracted material lives in the cache only (`staging/resources/at-rest-keys.json`, mode 0600); `~/.workbuddy-ai` (user profile) is never touched by the recipe.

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

## What works on Linux

- Electron 37.10.3 + the untouched `app.asar` boots; the main window renders
  *"Work Less, Deliver More"* with **Sign In** (1440×900, menu Edit/Window/Help/About).
- `[NetProxy] resolveTrustedCAs: bundled=146 system=362 merged=267` — TLS works.
- The app's own startup log reports `platform=linux arch=x64 electron=37.10.3`,
  `first_interactive_ms≈2.2 s` — no hang, no crash.
- The vendor system is platform-aware and **skips cleanly** instead of crashing:
  `PortableGit: skipped (platform linux not in [win32])`, same for `node` and `python`.
- The bundled agent CLI **runs under Linux node**: `node app/cli/bin/codebuddy --version` → `2.176.0`.
- **Credential bootstrap**: `symmetricAvailable:true`, `asymmetricMaterialAvailable:true`,
  `wholeFileProtectionReady:true` — the daemon runtime is `ready` (§ below).
- **A real turn completes**: the agent replies in the window, the session ends
  `completed`, and the sidecar survives (see Evidence).

## The credential backend, solved (2026-11-30)

### Root cause

The at-rest key material comes from `electron.workbuddyStorage.loggerGet()` — a
custom V8 API compiled into Tencent's **patched Windows Electron**. Stock Linux
Electron has no such API, so `loadMainCredentialProtectionBootstrap` failed with
`invalid-key` and the sidecar was killed before it ever read a keyblob (the
`loggerGet` call is upstream of every file the app touches).

The material itself is a **build constant of the payload**, returned as a JSON
string:

```json
{"version":1,
 "atRestSecretKey":"<44-char canonical base64 of 32 non-zero bytes>",
 "atRestDeveloperPublicKey":{"alg":"RSA-OAEP-256","id":"<sha256 of DER>","key":"<SPKI DER>"}}
```

The symmetric protector is `sha256(atRestSecretKey string)`; its id is
`sha256(protector)[:16]` = **`9127dea1b44020a7`**. That id appears in the
`static-v1` slot of keyblobs created by the *real Windows exe* in two
independent Wine installs and in the keyblob the Linux port creates — i.e. it is
a build constant, not machine-derived (the per-machine part is the random 32-byte
master key sealed inside).

### Extraction at install time (disposable, gated)

`keys` reproduces, from the pinned installer, what the vendor's own executable
exposes:

1. `build-mini` assembles a minimal `app.asar` — the payload's real
   `package.json` with `main → dump.js` (our stub), plus **per-file `integrity`
   blocks** (SHA-256 + 4 MiB block list). Layout matches the loader byte for
   byte: `u32(4) + [u32 payload+4][u32 payload][u32 strLen][json][pad]`.
2. `patch-exe` rewrites, in a **copy** of `WorkBuddyAI.exe`, the embedded asar
   hash stored in the PE resource `Integrity` / `ElectronAsar` (ASCII hex,
   present exactly twice) to the mini archive's header hash. Both layers are
   needed: the archive-level hash and the per-file integrity blocks.
3. Guarded swap: the mini asar replaces the real one, the disposable exe runs
   under Wine (`dump.js` calls `loggerGet()` and writes
   `C:\wb_keydump.json`), then the real asar is restored and re-verified
   against its pin before anything else continues.
4. `emit` validates the dump against the pinned constants — logger SHA-256,
   `protectorKeyId`, canonical 32-byte secret, developer-key id = SHA-256(DER)
   — and writes `staging/resources/at-rest-keys.json` (mode 0600). The raw
   dump is deleted; the patched exe copy is deleted; nothing leaves the cache.

`pins.env` carries the gates: `WB_ASAR_SHA256` (payload),
`WB_AT_REST_LOGGER_SHA256` and `WB_PROTECTOR_KEY_ID` (material). A different
build changes them and the run fails closed.

### Reimplementation on Linux (not a bypass)

`main-shim.js` becomes the app's entry point and injects the missing API before
the real entry runs:

```js
electron.workbuddyStorage = { loggerGet: () => <extracted JSON string> }
module.exports = require('./main/index.js')
```

From there the app's **own** bootstrap runs unmodified: it parses the payload,
derives the protector, and creates `~/.workbuddy-ai/keyblob` (336 B, `static-v1`
slot). The Linux keyblob is byte-compatible with the Windows one — verified in
both directions: an independent unwrap of the Linux keyblob using the AAD
recipe read from the vendor's own `buildAuthenticatedContextAad`
(`WB-AAD\0` + suite/framing/scheme length-prefixed fields) recovers the 32-byte
master key whose `sha256[:16]` equals the keyblob's `keyId`; the same unwrap of
the Wine keyblob recovers its master key as well.

### Evidence (2026-11-30)

`~/.workbuddy-ai/logs/main.log`:

```
[CredentialBootstrap] main bootstrap created
  {"policy":"fields","symmetricAvailable":true,"asymmetricMaterialAvailable":true}
[CredentialBootstrap] daemon delivery
  {"event":"delivery-started","policy":"fields","symmetricAvailable":true,...}
```

Every earlier run had `symmetricAvailable:false`, `symmetricUnavailableCategory:"invalid-key"`.
`~/.workbuddy-ai/logs/daemon.log`:

```
[CredentialBootstrap] daemon runtime configured
  {"configured":true,"runtimeStatus":"ready","wholeFileProtectionReady":true}
[conversation-hook] completed {"hookName":"acquireLocalHttpRuntime","status":"completed"}
```

`acquireLocalHttpRuntime` had failed with `reasonCode:"THREW"` in every previous
attempt. The conversation list shows the turn session `completed`
(`name":"Casual greeting","cwd":"/home/danny/Development/ISyCo"`), and the UI
reported "Completed 32s" / 1.44 credits.

Cosmetic warns that remain and do not block turns: the Turing SDK device-token
refresh is "only supported on desktop macOS and Windows" (skipped), `/v2/chat/busy`
answers 404 (a status probe), the `inspiration-community` MCP server 404s, and
the `weixinpay` stdio probe points at a Windows binary.

## The turn, before the fix (historical trace, 2026-11-29)

This trace is why the root cause was local, not network or model. `daemon.log`,
one conversation, in order:

```
[ConversationPool] pool:state-change-forward   idle -> working
[conversation-runtime] launch-spec resolved    envCount=80 mcpCount=6 argsCount=27
[conversation-hooks] prewarm activate failed   "prewarm IPC closed before response"
[sidecar-manager] createSession                cwd=/home/danny/Development/ISyCo port=0
[Sidecar] spawn details                        command=<staging>/workbuddy   (Electron as its own runtime)
[Sidecar] [CredentialBootstrap] sidecar state  {symmetricAvailable:false, asymmetricMaterialAvailable:false}
[Sidecar] [CredentialBootstrap] CBC delivery unavailable  {elapsedMs:128}
[Sidecar] Killing session (pid=465778)         -> runtime exited {exitCode:0, signal:15}
[conversation-hook] failed                     acquireLocalHttpRuntime
[ConversationPool] working -> failed           -> "Task failed", UI: CONNECT_FAILED
```

## Tried, and did not help (negative results kept)

| Attempt | Result |
|---|---|
| Sign in with a real account | Account, plan and credits load. `.master.key` (32 B) appears in `~/.workbuddy-ai/connectors/<uid>/`. `runtimeStatus` stayed `unavailable` / `invalid-key` **until** the missing `loggerGet` backend was shimmed in. |
| `CODEBUDDY_CREDENTIALS_IN_MEMORY=1` | No change: `policy:"fields"`, `symmetricAvailable:false`, `invalid-key`. Delivery is acknowledged and the sidecar is killed anyway. |
| Seed the installer's keyblob | The NSIS installer run under Wine **did** create `<wine>/drive_c/users/<user>/.workbuddy-ai/keyblob` (336 B, valid v1 JSON with a `static-v1` slot). Copying it to `~/.workbuddy-ai/keyblob` changed nothing — the main process died at `loggerGet` before reading any keyblob. Seeding could never fix a failure that is upstream of the file. |

These three results together located the failure upstream of the keyblob, in the
`loggerGet` call itself — which is where the fix landed.

## Open

| Gap | Evidence | Next step |
|---|---|---|
| `slidep` | `[slidep] no slidep archive for linux-x64, skipping`; the build manifest hardcodes `darwin-arm64`, `darwin-x64`, `win32-x64` only | add a `linux-x64` entry + repack `vendor/slidep.tar.gz` (slidep is plain JS) |
| Agent CLI natives | `cli/bin/native/win32-*/job-object.node`, `@lydell/node-pty-win32-x64`, `koffi/build/koffi/win32_x64`, `vendor/ripgrep/x64-win32/rg.exe`, `vendor/genie-trash/win32-x64.exe` | Linux siblings at matching versions (`@lydell/node-pty-linux-x64`, koffi linux, ripgrep linux) |
| Agent sandbox | `cli/vendor/sandbox/5.11.4/*` = Tencent TSBX (`sandbox-cli.exe`, `tsbx*.dll`, `betterleaks.exe`) | Windows-only; needs a Linux sandbox (bwrap/landlock) or a no-sandbox fallback |
| Bundled runtimes | `vendor/node.zip`, `vendor/PortableGit`, `vendor/python` are win builds and skipped by design on Linux | use the system git/python and the staged Linux node 22.22.2 |

## Notes

- `install-manifest.json` lists paths only (no hashes), so swapping binaries
  does not trip a build-level hash gate. `RepairApp.exe` would restore Windows
  files — do not run it on a ported tree.
- Electron's Windows asar integrity is real here: the expected value lives in a
  PE resource of type `Integrity`, name `ElectronAsar`, and the archive header
  carries per-file integrity blocks (all 11 589 entries). The recipe's extraction
  step is the only place either is touched, on a disposable copy, with the
  payload restored and re-verified in the same run.
- Key material hygiene: the extracted JSON is a build constant, written with
  mode 0600 inside the recipe cache only. It is never committed, never copied
  into the repo, and the raw Wine dump is removed after validation.
- `resources/vendor/slidep.tar.gz` is platform-neutral JS (`slidep/dist`,
  `slidep/node_modules`); it is skipped only because the build manifest has no
  `linux-x64` key.
