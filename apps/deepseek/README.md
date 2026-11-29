# DeepSeek Harness — Linux port

**Target:** official DeepSeek desktop client (`DeepSeek Harness`), v0.2.2-rc.5.
**Upstream status:** Windows x64 + macOS arm64 only. Its own packaging README says
*"Linux is not a supported Desktop release target."*
**Why it is portable anyway:** Electron 44.7.0 + electron-builder. The application is
plain JavaScript split between an Electron shell and a bundled `dsh` Node runtime.
The only Linux blockers are one platform allowlist, Windows/macOS runtime binaries,
and native modules shipped per platform — there is no runtime integrity check.

**Status 2026-11-29: working.** The window renders, the account signs in, a real
turn completes (first measured turn: 12 s, 155 tok/s) and the dock shows the
vendor icon. Reproduced steps, patches, traps and the remaining gaps:
[`docs/RUN.md`](docs/RUN.md).

## Recipe

```bash
./transmute.sh deepseek verify  [installer.exe]   # hash + which known build
./transmute.sh deepseek inspect [installer.exe]   # extract (wine, isolated) + payload map
./transmute.sh deepseek install [staging-dir]      # payload + icon + launcher + .desktop
```

`verify` and `inspect` are self-contained. `install` deploys an already-staged
Linux tree (default `~/.cache/lainux/deepseek/staging`); assembling that staging
tree is still a documented manual sequence, not a single command — see
[`docs/RUN.md`](docs/RUN.md) for the eight steps and the two patches. Automating
it (wine extract → Electron/node download → native swaps → patch → install) is the
next piece of work.

What `install` produces:

```
~/.local/share/deepseek-harness/                     payload
~/.local/bin/deepseek-harness                        launcher (--no-sandbox)
~/.local/share/applications/deepseek-harness.desktop StartupWMClass=deepseek-ai-dsh-desktop
~/.local/share/icons/hicolor/<9 sizes>/apps/deepseek-harness.png
~/.dsh/                                              user data, never touched
```

## Provenance rules

- Nothing upstream is tracked in git.
- The installer stays in the user's download folder; `verify` only reads it.
- **Installer bytes are not stable upstream.** On 2026-11-29 the same URL, filename
  and version served two different builds (299 594 368 B from a browser download and
  299 593 552 B from a fresh `curl`). The installer hash is therefore a *provenance
  record*, not the gate. The gate is `DSH_ASAR_SHA256` in `pins.env`, filled by
  `inspect`: the payload we actually execute.

## Payload map (0.2.2-rc.5, win-x64)

| Item | Value |
|---|---|
| Electron | 44.7.0 |
| `resources/app.asar` | 209 083 007 B, sha256 `83056cd15d2bd3d42c076362dfb07d2c4b920d579f1c374680dd34bbf2a2877d` |
| `app.asar.unpacked` | 260 MB, 11 `.node`, **0 for Linux** |
| `resources/runtime` | 273 MB: bundled node 24.21.0 (win), pnpm 11.28.5, CPython (win) |
| Shell entry | `lib/main.js` (ESM, 848 KB) |
| Build commit | `3f85d888b1297107937d9bd5b853f7e733e179a4` |
| Window `WM_CLASS` | `deepseek-ai-dsh-desktop` |
| User data | `~/.dsh` (hardcoded; `profiles/desktop`, `storages/workspace.json`, `.credentials.yaml`) |
| Update feed | `https://download.deepseek.com/dsh-desk/feeds/win-x64/` (generic provider, inert on Linux) |

Native packages that ship Windows/macOS only, and the Linux sibling each needs:

| Payload | Linux sibling | Version note |
|---|---|---|
| `@img/sharp-win32-x64` | `@img/sharp-linux-x64` | 0.35.5 |
| — | `@img/sharp-libvips-linux-x64` | **1.3.4** (libvips versions independently) |
| `@koromix/koffi-win32-x64` | `@koromix/koffi-linux-x64` | 3.1.1 |
| `@vscode/ripgrep-win32-x64` | `@vscode/ripgrep-linux-x64` | 1.18.0 |
| `sherpa-onnx-win-x64` | `sherpa-onnx-linux-x64` | 1.13.8 |
| `node-addon-require-builtin-win32-x64-msvc` | `node-addon-require-builtin-linux-x64-gnu` | 0.1.9 |
| — | `@deepseek-ai/node-addon-system-linux-x64` | 0.1.2 (flock/landlock, loaded lazily) |
| `node-pty` (darwin/win prebuilds only) | — | needs a build against Electron's ABI |
| `@deepseek-ai/libreoffice-kit-win32-x64` | — | **404 upstream**; Office must fall back to WASM |
| `office-kit/frame-forwarding` | — | darwin + win32 prebuilds only |

`audit-natives.py <app-dir>` re-runs that check against any staged tree and exits
non-zero when a required sibling for the target platform is absent.

## Port surface

Four changes, all small:

1. **Platform allowlist** — `lib/main.js` throws
   `"desktop policy: unsupported platform"` when
   `!["win32","darwin"].includes(process.platform)`. Add `"linux"`.
2. **macOS default** — the desktop-platform view resolves
   `process.platform === "win32" ? "win32" : "darwin"`, so Linux is reported as
   macOS. Map Linux explicitly. (Same class of bug as Qwen's `getPlatformDir`.)
3. **Runtime binaries** — `resources/runtime/primary-runtime/dependencies/{node,pnpm,python}`
   are Windows builds. The shell already resolves the node binary as
   `process.platform === "win32" ? "node.exe" : "node"`, and
   `resources/runtime/bin/node` is a POSIX shim (`exec "$DSH_DESKTOP_NODE_EXECUTABLE"`),
   so Linux binaries drop into the same paths.
4. **Auto-update** — `resources/app-update.yml` points at the win-x64 feed. It is
   left in place on purpose: on Linux electron-updater bails with
   *"APPIMAGE env is not defined"* and never downloads, whereas deleting the file
   turns a harmless message into a configuration error.

Precedent in this corpus: Kimi's `daimon-bundle` (CPython/uv/jieba per platform),
Doubao's parametrised host brand, Qwen's asar patcher.
