# lAInux

> **AI apps, but make them Linux. A corpus of recipes that turn AI desktop apps with no Linux build into native Linux apps, on your own machine. Headliner: ⭐ Muse, which can now use your Linux computer.**
> *Zero proprietary redistribution · every input pinned by SHA-256 (fail closed) · your profile is never touched*

## ⭐ Star of the corpus: Muse, Meta's AI assistant, now with a Linux computer

Meta ships Muse for macOS only, as a native SwiftUI + Rust binary. It is not
Electron, so the usual asar swap has nothing to work on. lAInux takes another
route: a **clean-room Linux computer node** that speaks Muse's own device-link
protocol. You chat with Muse as usual, and Muse **uses your Linux machine** to
list, search, read and write files and run shell commands, with a native
confirmation dialog before anything changes.

- 🔐 **Native protocol, no emulation:** `Noise_XX_25519_AESGCM_SHA256` over WebSocket, streaming RPC, chunked framing, `client.register_capabilities` + `client.invoke`, written from scratch in Node 24.
- 🖥️ **Shows up as a real device:** your machine appears in Muse → Settings → Devices as `<hostname> (Linux)`.
- ✅ **Fail-closed approvals:** writes, shell commands and IsyMCP tool calls open a desktop dialog rendered by the Muse shell — the app's own dark card (question, one row per detail, the command/content preview). Mouse-only and deny by default; timeout, a closed dialog, no display or a shell that cannot answer all mean no. **Aprobar todo este turno** answers consent for the burst (reads, writes/shell inside `$HOME`, IsyMCP) while the sentinel still denies credentials and anything outside `$HOME`.
- ♻️ **Always on:** a `systemd --user` service that reconnects by itself, plus a desktop shell with its own dock icon.
- 🧾 **Verified live:** Muse listed a Linux folder, quoted a file word for word, created a folder, wrote a file and ran a shell command, each approved in the dialog; a rejected command came back as `permission_denied` and did nothing. Evidence: [`apps/muse/docs/evidence/`](apps/muse/docs/evidence/).

```bash
./transmute.sh muse install                 # desktop shell (icon from your own pinned Muse DMG)
muse-desktop                                # sign in inside the window
./apps/muse/daemon/install-service.sh       # Linux computer node as a user service
```

Full guide: [`apps/muse/README.md`](apps/muse/README.md) · protocol notes: [`apps/muse/docs/PROTOCOL.md`](apps/muse/docs/PROTOCOL.md)

## The corpus

Each app gets a recipe under `apps/<app>/`. A recipe takes the vendor's official
Windows or macOS package, fetches everything else from its official source, verifies each
input against a pinned SHA-256, and assembles a native Linux install under
`~/.local/share/<app>-desktop`. This repository holds **only scripts, text
patches and hashes**: no `.exe`, `.msix`, `.asar`, Electron runtime, icon or any
other vendor byte is ever committed (`tests/test_manus_recipe.sh` checks it).

| App | Upstream input (you supply / we fetch) | How it runs on Linux | Recipe |
|---|---|---|---|
| ⭐ **Muse (Meta)** | macOS `.dmg` (you supply it; used only as a pinned icon/RE reference) | Pinned Electron 43 shell for `muse.ai` + native Node 24 computer node (`muse-node`) with a desktop approval dialog styled like the app | [`apps/muse`](apps/muse/README.md) |
| **Qwen Desktop** | NSIS `.exe` from `download.qwen.ai` | Linux Electron 35 + patched `app.asar`, MCP via host `bun`/`uv` | [`apps/qwen`](apps/qwen/transmute.sh) → `qwen-transmute.sh` |
| **Manus Desktop** | Microsoft Store `.Msixbundle` (you supply it) | Linux Electron 43 + untouched `app.asar`; Windows-only companions re-hosted by [WINS](#wins-dependency) | [`apps/manus`](apps/manus/README.md) |

```bash
./transmute.sh list                 # apps in the corpus
./transmute.sh qwen --download      # same as ./qwen-transmute.sh --download
./transmute.sh muse install         # Muse desktop shell; then apps/muse/daemon/install-service.sh
./transmute.sh manus ~/Downloads/ManusAI.Manus_2.1.1.0_neutral_~_vajzd2mq3s8wj.Msixbundle
./transmute.sh <app> --uninstall    # removes the install, keeps ~/.config/<App>
```

## ⚖️ Legal Disclaimer & Notice of Non-Affiliation

1. **Non-Affiliation:** This is an independent interoperability project by **ISyCo Labs**. It is **NOT** affiliated with, endorsed by or sponsored by any vendor whose application it supports (including Meta Platforms / Muse, Alibaba Group / Qwen and Manus AI).
2. **Trademarks:** All product names, marks and images belong to their respective owners.
3. **Zero Redistribution:** The repository contains only original automation scripts, text patches and checksums. Vendor files are obtained by the end user from the vendor's official channels and transformed locally on the user's own machine.
4. **User Compliance:** Review and comply with each vendor's Terms of Service and license before downloading and running its client.

## Adding an app

1. `apps/<app>/transmute.sh` - first comment line `# Summary: ...` (shown by `./transmute.sh list`); accept `--dest`, `--bin-dir`, `--uninstall`, `-h`.
2. `apps/<app>/pins.env` - every upstream input as URL + `*_SHA256`, checked against the publisher's own checksum, with the date.
3. Use `lib/common.sh` (`verify_sha256`, `fetch_pinned`, `write_launcher`, `write_desktop_entry`) and `lib/msix.py` for MSIX / MSIX bundles.
4. Stage the build next to the destination and swap it in at the end; restore the previous install on failure.
5. Add an offline test under `tests/` (fail-closed pin, uninstall keeps the profile).

<a id="wins-dependency"></a>
## WINS dependency (Manus)

Manus ships Windows-only companions (its device operator is a Go `.exe` that talks to the cloud for the agent). The recipe re-hosts them with **WINS** (`wins heal-bin`, `wins heal-paths`, `wins port-context`): micro-Wine shims, a native git/pwsh bridge for the agent terminal, Linux↔`Z:\` path translation, a watchdog and a "Reconnect" entry in the device menu. Point the recipe at a WINS checkout with `--wins DIR` or `WINS_HOME`.

## 🧪 Tests

```bash
python3 -m unittest discover -s tests -p 'test_*.py'   # MSIX extractor (synthetic packages)
./tests/test_manus_recipe.sh                           # Manus recipe, offline, throwaway HOME
./test_e2e.sh                                          # Qwen pipeline (downloads)
(cd apps/muse/daemon && npm test)                       # Muse node: protocol, invokes, approvals (offline)
```

---

## Qwen Desktop

### ⚖️ Legal Disclaimer & Notice of Non-Affiliation

1. **Non-Affiliation:** This project is an independent research and interoperability tool developed by **ISyCo Labs**. It is **NOT** affiliated with, endorsed by, sponsored by, or associated in any way with **Alibaba Group**, **Alibaba Cloud**, or the **Qwen** development team.
2. **Trademark Notice:** "Qwen", "Alibaba", and all related names, marks, emblems, and images are registered trademarks of their respective owners.
3. **Zero Redistribution Policy:** This repository contains **ONLY original open-source automation scripts and text patches**. It does **NOT** contain, redistribute, or mirror any proprietary binaries (`.exe`, `.asar`), compiled Electron runtimes, application assets, or copyrighted iconography belonging to Alibaba.
4. **User Compliance:** All upstream files are fetched directly by the end-user from official Alibaba servers (`download.qwen.ai`) on demand. Users must review and comply with Qwen's official [Terms of Service](https://chat.qwen.ai/) and software license agreements before downloading and running the client.
5. **Distribution Status:** This repository is **publicly available** on GitHub as an open-source research pipeline. The code is published under the MIT license for transparency and community review.

---

### 🔍 Background & Architecture

Official public releases of Qwen Desktop currently target Windows and macOS. Reverse engineering and static analysis via REA (*Reverse Engineer Anything*) demonstrated that:
* The Windows client is packaged as an Electron v35.1.4 application.
* The application code contains **zero native C++ binary addons (`.node`)**; all logic is 100% portable JavaScript and standard web APIs.
* The only barrier preventing execution on Linux was an artificial platform check in `out/main/index.js` that threw `Unsupported platform: linux`, combined with a Windows-only auto-updater feed.

The **Qwen Linux Transmuter** automates the local adaptation on the user's machine:
```
[Official Windows .exe]
          │
          ▼  (Local extraction in user scratchpad)
[resources/app.asar]
          │
          ▼  (Local AST/regex patching via lib/patcher.py)
[Linux-Enabled app/] + [Official Native Linux Electron v35.1.4]
          │
          ▼  (Wire local MCP shims for bun / uv)
[Native Linux Desktop Application in ~/.local/share/qwen-desktop]
```

For the complete technical report, see [docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md).

---

### 🛡️ Security & Integrity (Fail-Closed)

To prevent supply-chain tampering and unexpected upstream payload drift, the pipeline enforces strict SHA-256 hash validation:

| Target | Upstream Source | Pinned SHA-256 |
|---|---|---|
| **Qwen Windows Installer v1.0.3.44** | `download.qwen.ai` | `393e4669402e48f3fa6cffd0ebaadfe597b06fb26a11b6aaf03f7ee74df26e60` |
| **Electron Runtime v35.1.4 (Linux x64)** | `github.com/electron/electron` | `19a6b1a90bb9c13ad5ba1dcb8ebe1b98d9f8b8488e7731e56199c2a4971d7b47` |

If any file hash does not match the pinned ledger, the pipeline **fails closed**, aborts immediately, and initiates an automatic rollback without altering existing configurations.

**Additional Hardening:**
* The patcher (`lib/patcher.py`) fails if no modifications are applied (prevents silent no-op patches).
* E2E tests run in fully isolated temporary directories — **never touching your real installation**.
* Launcher sandbox mode is configurable (`--no-sandbox` flag).

---

### 🚀 Quickstart

### Prerequisites
* Linux (x86_64, tested on Ubuntu 24.04 LTS).
* `python3`, `curl`, `unzip`, `sha256sum`.
* `wine` (for headless NSIS extraction) and `bunx` / `npx` (for ASAR extraction).
* *(Optional, for MCP tool calling)*: `bun` and `uv` / `uvx` in your host `$PATH`.

### Installation

1. **Option A: Transmute an existing downloaded installer:**
   ```bash
   ./qwen-transmute.sh ~/Descargas/Qwen-1.0.3.44-release-win-x64.exe
   ```

2. **Option B: Automatically download and verify the official release:**
   ```bash
   ./qwen-transmute.sh --download
   ```

3. **Option C: Run End-to-End (E2E) verification after transmuting:**
   ```bash
   ./qwen-transmute.sh --download --test-e2e
   ```

4. **Option D: Enable full sandboxing (requires AppArmor profile):**
   ```bash
   ./qwen-transmute.sh --download --test-e2e --no-sandbox
   ```

### Launching Qwen
Once transmutation is complete:
* **From Terminal:**
  ```bash
  qwen
  ```
* **From Desktop:** Open your application launcher and search for **"Qwen"**.

---

### 🔒 Modern Linux Sandbox & AppArmor Notice

Ubuntu 24.04+ restricts unprivileged user namespaces via AppArmor (`kernel.apparmor_restrict_unprivileged_userns = 1`). As a result, standard Electron applications require either:
1. Running with `--no-sandbox` (configured automatically in `~/.local/bin/qwen` by default), or
2. Registering an AppArmor profile in `/etc/apparmor.d/qwen` permitting unprivileged user namespace creation.

**To enable full sandboxing:**
```bash
# 1. Create AppArmor profile (one-time setup, requires sudo)
sudo tee /etc/apparmor.d/qwen << 'EOF'
#include <tunables/global>
profile qwen /home/*/.local/share/qwen-desktop/qwen {
  #include <abstractions/base>
  #include <abstractions/fonts>
  capability setuid,
  capability setgid,
  network inet,
  network inet6,
  unix (send, receive),
  /home/*/.local/share/qwen-desktop/** r,
  /home/*/.config/Qwen/** rwk,
  /home/*/.cache/qwen-transmuter/** r,
  owner /home/*/.local/share/qwen-desktop/qwen ix,
  owner /home/*/.local/share/qwen-desktop/** m,
  owner /tmp/** rw,
  owner /run/user/*/wayland* rw,
  owner @{PROC}/[0-9]*/** r,
  # Allow unprivileged user namespaces for Electron sandbox
  namespace unprivileged,
}
EOF

# 2. Load profile
sudo apparmor_parser -r /etc/apparmor.d/qwen

# 3. Re-run transmuter with --no-sandbox flag (disables the launcher's --no-sandbox)
./qwen-transmute.sh --download --test-e2e --no-sandbox
```

---

### 🧪 E2E Test Suite

A standalone test suite is provided to verify idempotency, clean uninstallation, and canary startup. **Tests run in isolated temporary directories and NEVER touch your real `~/.local/share/qwen-desktop` or `~/.local/bin/qwen`.**

```bash
./test_e2e.sh
```

---

### 🗑️ Clean Uninstallation

The transmuter provides a clean uninstallation flag that removes the native runtime, launcher, and desktop shortcut while **strictly preserving** your user data, login sessions, and chat history in `~/.config/Qwen`:
```bash
./qwen-transmute.sh --uninstall
```

---

### 📦 AppImage Support

> **Status:** Not yet implemented in the published pipeline. The reverse engineering report documents successful manual AppImage builds (171 MB self-contained bundle). A future PR will add `./qwen-transmute.sh --appimage` to generate a distributable AppImage artifact.

---

---

## 📄 License

This transmutation pipeline and documentation are licensed under the [MIT License](LICENSE).
