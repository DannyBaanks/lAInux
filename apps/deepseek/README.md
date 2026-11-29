# DeepSeek Harness — Linux port

**Target:** official DeepSeek desktop client (`DeepSeek Harness`), v0.2.2-rc.5.
**Upstream status:** Windows x64 + macOS arm64 only. Its own packaging README says
*"Linux is not a supported Desktop release target."*
**Why it is portable anyway:** Electron 44.7.0 + electron-builder. The application is
plain JavaScript split between an Electron shell and a bundled `dsh` Node runtime.
The only Linux blockers are one platform allowlist, Windows/macOS runtime binaries,
and native modules shipped per platform.

## Recipe

```bash
./transmute.sh deepseek verify  [installer.exe]   # hash + which known build
./transmute.sh deepseek inspect [installer.exe]   # extract (wine, isolated) + payload map
```

`install` is not implemented yet: it lands after the first successful Linux run.

**Status 2026-11-29: the shell boots on Linux and the window renders** — local dsh
host on `127.0.0.1` with a token, welcome screen, no crash log. Reproduced steps,
patches and the remaining gaps: [`docs/RUN.md`](docs/RUN.md).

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
| Update feed | `https://download.deepseek.com/dsh-desk/feeds/win-x64/` (generic provider) |

Platform-specific packages that have no Linux counterpart in the payload:
`@img/sharp-win32-x64`, `@koromix/koffi-win32-x64`,
`node-addon-require-builtin-win32-x64-msvc`, `node-pty/prebuilds/win32-x64`,
`@vscode/ripgrep-win32-x64`, `sherpa-onnx-win-x64`,
`@deepseek-ai/libreoffice-kit-win32-x64`,
`@deepseek-ai/office-kit/frame-forwarding` (darwin + win32 only).

## Port surface

Three patches, all small, no runtime integrity check exists in `lib/main.js`:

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
4. **Auto-update** — `resources/app-update.yml` points at the win-x64 feed;
   disable or repoint it before the first run, otherwise the updater tries to
   install a Windows package.

Precedent in this corpus: Kimi's `daimon-bundle` (CPython/uv/jieba per platform),
Doubao's parametrised host brand, Qwen's asar patcher.
