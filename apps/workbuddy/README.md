# WorkBuddy AI — Linux port

**Target:** WorkBuddy AI (Tencent), v5.11.7 build 525fde10, Windows x64 NSIS 3.11.
**App identity:** `@genie/workbuddy-desktop` 5.11.7, author *Tencent Technology (Shenzhen)*, endpoints `workbuddy.ai` / `codebuddy.ai` / `copilot.tencent.com`. It is the WorkBuddy-branded build of **CodeBuddy**.
**Status 2026-11-29: PARTIAL.** The shell boots on Linux, the main window renders, **sign-in works** (account, plan, credits all shown) and the agent CLI runs under Linux node. A turn still fails: the local agent sidecar is spawned and then killed because the credential bootstrap delivers no key material (§ The turn, traced).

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

## The turn, traced (2026-11-29 19:01, after signing in)

`~/.workbuddy-ai/logs/daemon.log`, one conversation, in order:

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

So `CONNECT_FAILED` is not the network and not the model: the *local* agent runtime
is started and immediately killed by its own credential handshake. `daemon.log`
also shows `/v2/chat/busy` answering 404 (a status poll, harmless) and two custom
MCP servers failing (`weixinpay` stdio probe: `bin/run-node` is a Windows binary;
`inspiration-community`: HTTP 404).

Key material is present but not accepted: `~/.workbuddy-ai/connectors/<uid>/.master.key`
is exactly 32 bytes, created at 19:00:33 — i.e. **at sign-in**, after the failing
bootstrap. The master-key store also uses a `connector-keys/` directory and a
`.workbuddy-key-fallback` marker, and the harness rejects an at-rest key that is
not exactly 32 bytes (`AT_REST_KEY_LENGTH_INVALID`); the asymmetric half needs a
`userKey` plus a build-shipped `developerPublicKey` (RSA-3072 SPKI DER, error code
`DEVELOPER_PUBLIC_KEY_INVALID`).

## Tried, and did not help (negative results kept)

| Attempt | Result |
|---|---|
| Sign in with a real account | Account, plan and credits load. `.master.key` (32 B) appears in `~/.workbuddy-ai/connectors/<uid>/` at that moment. `runtimeStatus` stays `unavailable` / `invalid-key`. |
| `CODEBUDDY_CREDENTIALS_IN_MEMORY=1` | No change: `policy:"fields"`, `symmetricAvailable:false`, `asymmetricMaterialAvailable:false`, `invalid-key`. Delivery is acknowledged (`delivery-acknowledged`, 494 ms) and the sidecar is killed anyway. |
| Seed the installer's keyblob | The NSIS installer run under Wine **did** create `<wine>/drive_c/users/<user>/.workbuddy-ai/keyblob` (336 B, valid v1 JSON with a `static-v1` slot). Copying it to `~/.workbuddy-ai/keyblob` changed nothing; removed again. |

From the harness source, `invalid-key` is produced when the at-rest bootstrap cannot be
decoded: `decodeAtRestEncryptionBootstrap` / `normalizeAtRestDeveloperPublicKey`
(RSA-3072 SPKI DER), or by `configureCredentialProtection` when the symmetric key
is absent and the caller classified it invalid. There is **no** keyblob in the real
`~/.workbuddy-ai`, so the failure is upstream of the file — either the build-shipped
`developerPublicKey` or the protector key with no Linux backend.

## Open

| Gap | Evidence | Next step |
|---|---|---|
| Credential bootstrap (`invalid-key`) | **Signing in does not fix it**: `.master.key` exists (32 B, created at login) yet `symmetricAvailable`/`asymmetricMaterialAvailable` stay false and the sidecar is killed | read `CredentialMasterKeyStore` + the `developerPublicKey` validation in `@genie/agent-harness/cli/dist-server`; try `CODEBUDDY_CREDENTIALS_IN_MEMORY=1` (auth session kept in memory) to see whether the bootstrap line changes |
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
