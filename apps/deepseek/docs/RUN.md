# First live run on Linux — 2026-11-29

Result: **the shell boots and the app window renders on Linux x64.**
No upstream binary is tracked; this is a local staging build from the user's own installer.

> **This is the first-run record, kept as evidence.** The sequence below is now
> automated: `./transmute.sh deepseek install` runs all of it (fetch → extract →
> patch → verify → deploy) in one command, measured at 5 min 54 s. The manual
> steps stay here because they are how the port was found, and because a future
> upstream payload will have to be re-mapped the same way.

## Observed

```
dsh web: http://127.0.0.1:42783/?token=…
```

- `GET /` with the token → `303` → `200`, `text/html`, 41 916 bytes (the dsh boot page).
- Window class/title `DeepSeek Harness`, 628×795, menu bar `Solicitud | Edit`.
- Welcome screen renders in Spanish: "Bienvenido a DeepSeek Harness",
  buttons "Iniciar sesión" and "Agregar clave API".
- No crash log after boot; the app stayed up until killed.

Environment: Electron 44.7.0, node 24.21.0, platform `linux x64`.
The app's own diagnostic logger reports exactly that, which is how the platform
patch was confirmed (see `logs/crash-*.log` only for the pre-patch attempts).

## Staging steps that produced it

Reproduced by hand in `~/.cache/lainux/deepseek/staging`; `install` will codify this.

1. Unzip `electron-v44.7.0-linux-x64.zip` into the staging root.
2. Copy from the wine-extracted payload:
   `resources/{app.asar, app.asar.unpacked, runtime, app-update.yml, icon.png, tray.ico}`.
3. `rm resources/default_app.asar`.
4. Unpack `app.asar` → `resources/app`, merge `app.asar.unpacked` over it, then
   move `app.asar` aside (`app.asar.upstream`). Electron prefers `app.asar` over
   the directory, so it must not stay in place.
5. Linux node **24.21.0** → `resources/runtime/primary-runtime/dependencies/node/bin/node`
   (delete `node.exe`). The shell already resolves `win32 ? "node.exe" : "node"`.
6. Swap native packages for their Linux builds at the **exact** payload versions:

   | payload (win) | Linux replacement |
   |---|---|
   | `@img/sharp-win32-x64` 0.35.5 | `@img/sharp-linux-x64` 0.35.5 |
   | `@koromix/koffi-win32-x64` 3.1.1 | `@koromix/koffi-linux-x64` 3.1.1 |
   | `@vscode/ripgrep-win32-x64` 1.18.0 | `@vscode/ripgrep-linux-x64` 1.18.0 |
   | `sherpa-onnx-win-x64` 1.13.8 | `sherpa-onnx-linux-x64` 1.13.8 |
   | `node-addon-require-builtin-win32-x64-msvc` 0.1.9 | `node-addon-require-builtin-linux-x64-gnu` 0.1.9 |

7. Patch `resources/app/lib/main.js` — exactly two edits:

   ```js
   // 1. platform allowlist (throws "desktop policy: unsupported platform")
   - if (!["win32", "darwin"].includes(process.platform)
   + if (!["win32", "darwin", "linux"].includes(process.platform)

   // 2. desktop platform view defaulted every non-Windows host to macOS
   - process.platform === "win32" ? "win32" : "darwin"
   + process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux"
   ```

8. Copy `electron` → `deepseek-harness` and run it. **Run the renamed binary, not
   `electron .`**: the bare `electron <appdir>` form is "unpackaged", and the shell
   then demands `DSH_DESKTOP_PRIMARY_RUNTIME_DIR` and exits.

```bash
XDG_CONFIG_HOME=… XDG_CACHE_HOME=… XDG_DATA_HOME=… ./deepseek-harness --no-sandbox
```

## Second run: authenticated UI

Relaunched from the same staging: the app came up **already logged in** (account
"Danny Banks") with the real workspace UI — `Nueva sesión`, `Complementos`,
`Tareas de automatización`, `Espacios de trabajo`, bonus-credit notice — not just
the welcome screen. So login, the local host and the renderer all work end to end.

**Profile location correction:** the Electron profile honours
`XDG_CONFIG_HOME` (`@deepseek-ai/dsh-desktop`), but the dsh runtime keeps its own
home at **`~/.dsh`** (hardcoded, not XDG):

```
~/.dsh/profiles/desktop/{cordis.yml, cordis.patch.yml, package.json, pnpm-workspace.yaml}
~/.dsh/storages/workspace.json
~/.dsh/.credentials.yaml        # session/auth lives here
~/.dsh/.anonymous-user-id
```

That is the directory a real `install` must treat as user data: preserve it,
never ship it, and never wipe it on uninstall.

## Trap found

Two instances fight over the Electron singleton. The first attempt (the unpackaged
`electron .` form) logged a startup error but **kept running** and held
`SingletonLock`; the renamed binary then exited instantly with an empty stdout.
Check `…/dsh-desktop/SingletonLock` (it carries `host-pid`) before blaming the port.

## Third fix: the native audit (first turn failed)

The first real turn failed with:

```
Este turno falló  Cannot find module '@deepseek-ai/node-addon-system-linux-x64/package.json'
Require stack:
- …/dsh/node_modules/@deepseek-ai/node-addon-system/lib/flock.js
```

That package was not in the `app.asar.unpacked` scan — it lives in the asar tree,
and `flock.js` only loads it **at first use**, so the app boots and the UI works
until something takes a file lock.

`audit-natives.py` now sweeps the whole staged tree, reads every
`node_modules/**/package.json`, and reports the platform-suffixed
`optionalDependencies` whose target sibling is absent. Two were missing:

| Package | Needed sibling | Version |
|---|---|---|
| `@deepseek-ai/node-addon-system` 0.1.2 | `@deepseek-ai/node-addon-system-linux-x64` | 0.1.2 |
| `sharp` 0.35.5 | `@img/sharp-libvips-linux-x64` | **1.3.4** (libvips has its own version line, not sharp's 0.35.5) |

Verified after installing them, with the bundled Linux node:

```
flock.js            -> import OK, exports: tryLockExclusive
sharp               -> OK, vips 8.18.7, sharp 0.35.5
audit-natives.py    -> all required linux-x64 native packages present
```

Remaining known gap: `@deepseek-ai/libreoffice-kit` declares no Linux sibling at
all (Office conversion must fall back to WASM).

## Fourth step: install, launcher and the dock icon

The port runs from an ad-hoc staging tree, so GNOME showed its default gear icon:
the packaged window's `WM_CLASS` is **`deepseek-ai-dsh-desktop`** (verified with
`xprop`), and with no `.desktop` claiming that class the shell has nothing to bind.

`transmute.sh deepseek install [staging]` now deploys:

```
~/.local/share/deepseek-harness/          payload (1.8 GB)
~/.local/bin/deepseek-harness             launcher (--no-sandbox)
~/.local/share/applications/deepseek-harness.desktop
    StartupWMClass=deepseek-ai-dsh-desktop
~/.local/share/icons/hicolor/<9 sizes>/apps/deepseek-harness.png
~/.local/share/icons/hicolor/1024x1024/apps/deepseek-ai-dsh-desktop.png
```

The payload ships one 1024×1024 `resources/icon.png`; the recipe derives the nine
sizes GNOME asks for (`convert`) and also installs a copy named after the window
class, which is the other half of how the shell resolves a running window.

Result: the dock shows the DeepSeek whale instead of the generic gear, and the
entry appears in the app grid. `desktop-file-validate` is clean (one main
category: `Development;Utility;` — a second main category only earns a hint).

## Still open

| Gap | Effect | Note |
|---|---|---|
| ~~`node-pty` 1.2.0-beta.15~~ | ~~no Linux prebuild in the tarball (darwin/win only)~~ | **solved**: compiled from the payload's own N-API source at build time (`build/Release/pty.node`); verified under node 24.22.2 and Electron 44.7's node — pty spawn + exit codes |
| `@deepseek-ai/libreoffice-kit-linux-x64` | **404 upstream** | Office conversion should fall back to WASM per the kit's design |
| bundled CPython (Windows) | Office/document skills | replace with a Linux 3.12 of the same series |
| `app-update.yml` → `feeds/win-x64/` | updater would fetch a Windows package | disable on Linux |
| login / model calls | untested | next gate |
