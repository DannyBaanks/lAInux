# lAInux

**AI apps, but make them Linux.** 🐧

Nine reproducible recipes for AI desktop applications that ship no official Linux build. Every recipe works **locally, on your machine**, from the vendor's own input — no repackaged binaries are distributed here.

*En español: nueve recetas para llevar clientes de IA a Linux sin redistribuir los binarios propietarios de sus fabricantes.*

## The apps

| App | Upstream input (you supply / we fetch) | How it runs on Linux | Status | Recipe |
|---|---|---|---|---|
| **DeepSeek Harness** | NSIS `.exe` from `download.deepseek.com` | Electron 44.7.0 + unpacked `app.asar`, Linux node 24.21.0 inside the bundled `dsh` runtime, seven native packages swapped at payload versions, `node-pty` compiled from the payload's own N-API source, two patches in `lib/main.js` | **Verified 2026-11-29** — boots, signs in, completes real turns, dock icon. Office still gapped (WASM fallback) | [`apps/deepseek`](apps/deepseek/README.md) |
| **Dola** (intl. Doubao) | `biz.pak` from your Dola install | Vendor UI on the lAInux Electron host; third-party sign-in in your default browser | UI and login recorded; some native popup views missing | [`apps/dola`](apps/dola/README.md) |
| **Doubao 豆包** | Package from its CDN (fetched, pinned to the MD5 its update API publishes + our SHA-256) | Vendor `biz.pak` UI on the shared host, brand `doubao` | Install documented; **interactive login not established** | [`apps/doubao`](apps/doubao/transmute.sh) |
| **Gemini desktop** | Package from `dl.google.com` (fetched, pinned to Google's own update hash) | Electron 44 + untouched `app.asar`; Google sign-in inside the app | **Verified 2026-11-14** — startup, sign-in, chat. Windows-only helpers gapped | [`apps/gemini`](apps/gemini/README.md) |
| **Kimi + Kimi Work** | Installer from Moonshot's CDN (fetched, pinned to the CDN MD5 + our SHA-256) | Electron 43 + untouched `app.asar`; Kimi Work's daimon on Linux CPython/uv, driven by Kimi's own Electron as Node | **Verified 2026-11-14** — sign-in, chat, daimon `ready`. Claw and Windows helpers gapped | [`apps/kimi`](apps/kimi/README.md) |
| **Manus Desktop** | Microsoft Store `.Msixbundle` | Electron 43 + untouched `app.asar`; Windows companions re-hosted by WINS | Install and companion path documented; needs independent end-to-end evidence | [`apps/manus`](apps/manus/README.md) |
| **Muse** (Meta) | macOS `Muse-14.1.dmg` (icon + RE reference) | Not Electron: hardened Electron shell for `muse.ai` **plus** a clean-room Node 24 Linux computer node (`Noise_XX_25519_AESGCM_SHA256`, streaming RPC, `zenity` approvals, `systemd --user`) | **Verified 2026-11-27** — device registered, files read/written, shell command approved and denied | [`apps/muse`](apps/muse/README.md) |
| **Qwen Desktop** | NSIS `.exe` from `download.qwen.ai` | Electron 35 + patched `app.asar`; MCP through host `bun`/`uv` | Startup, desktop integration and MCP wiring documented; re-check current upstream release | [`apps/qwen`](apps/qwen/transmute.sh) → `qwen-transmute.sh` |
| **WorkBuddy AI** (Tencent) | NSIS `.exe` from `workbuddy.ai` (you supply; no stable public URL) | Electron 37.10.3 + unpacked `app.asar`, Linux node 22.22.2 for the bundled `@genie/agent-cli` 2.176.0; the Windows at-rest credential backend reimplemented — build key material extracted at install time from the pinned payload (disposable patched exe + mini asar under Wine) and exposed to the stock Linux Electron through `main-shim.js` | **Verified 2026-11-30** — boots, signs in, completes real turns, dock icon. `slidep`, CLI natives and the TSBX sandbox are Windows-only | [`apps/workbuddy`](apps/workbuddy/README.md) |

Feature-level status, known gaps and the evidence behind each row: [**Compatibility & evidence**](docs/COMPATIBILITY.md). A row in this table is a strategy, not an unconditional full-support claim.

## How a recipe works

Same shape for every app, different details:

1. **Take the vendor's own package** — Windows `.exe`/`.msixbundle` or macOS `.dmg`, either supplied by you or fetched from the vendor's official channel.
2. **Pin and verify** — every input is checked against a SHA-256 (plus the publisher's own checksum when they publish one). A mismatch stops the run before anything is written.
3. **Extract, adapt, replace** — unpack the app, patch the platform gates it enforces, and swap Windows/macOS runtime pieces (Electron, node, native `.node` modules, helpers) for their Linux counterparts at the matching versions.
4. **Install behind a launcher** — payload under `~/.local/share/<app>-desktop`, a launcher in `~/.local/bin`, a `.desktop` entry bound to the app's real `WM_CLASS`, icons derived from the vendor's own artwork. The user's profile is never modified or removed.

The catch is always step 3, and it is different per app: an allowlist for one, a re-hosted companion bridge for another, a rebuilt agent runtime for a third, a clean-room protocol client for Muse.

## Quick start

```bash
./transmute.sh list                        # apps in the corpus
./transmute.sh muse install                # then ./apps/muse/daemon/install-service.sh for the device node
./transmute.sh qwen --download             # same as ./qwen-transmute.sh --download
./transmute.sh manus ~/Downloads/ManusAI.Manus_2.1.1.0_neutral_~_vazd2mq3s8wj.Msixbundle
./transmute.sh dola ~/Applications/Dola-Wine-1.0.0-x86_64.AppImage   # or your Dola folder / its biz.pak
./transmute.sh gemini                      # fetches, verifies and installs
./transmute.sh doubao
./transmute.sh kimi
./transmute.sh deepseek install            # deploys a staged build — see apps/deepseek/docs/RUN.md
./transmute.sh <app> --uninstall           # removes the install, keeps the user profile
```

Each app's own README documents its flags, pins and the exact gaps that remain.

## Ground rules

- **No vendor bytes in Git.** Only scripts, text patches and checksums. Every artifact is obtained by you from the vendor and transformed on your machine.
- **Fail closed.** An unexpected hash or an unrecognised payload structure aborts the run; nothing is installed from an unverified input.
- **Stage, then swap.** Builds are assembled next to the destination and swapped in, so a failure leaves the previous install intact.
- **Your profile is yours.** Uninstall removes the install, launcher and desktop entry; chat history, sessions and credentials stay.
- **A Linux window is not a support claim.** Some features depend on Windows-only helpers, native modules or vendor services. Say what is demonstrated, and where it stops.

## Ubuntu 24.04 and the Electron sandbox

Ubuntu 24.04+ restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`), so stock Electron builds need either `--no-sandbox` (what the generated launchers use) or an AppArmor profile for the app's binary. The launchers document the flag; hardening it per app is up to you.

<a id="wins-dependency"></a>
## WINS dependency

Manus ships Windows-only companions (its device operator is a Go `.exe` that talks to the agent cloud). That recipe re-hosts them with **WINS** (`wins heal-bin`, `wins heal-paths`, `wins port-context`): micro-Wine shims, a native git/pwsh bridge, Linux↔`Z:\` path translation and a reconnect entry in the device menu. Point the recipe at a WINS checkout with `--wins DIR` or `WINS_HOME`. Apps that need no Windows companion do not use it.

## Tests

Every recipe keeps an offline test that runs under a throwaway `HOME`:

```bash
for t in tests/test_*_recipe.sh; do "$t"; done      # per-app recipes, no network
python3 -m unittest discover -s tests -p 'test_*.py' # asar / msix / pak readers
(cd apps/muse/daemon && npm test)                    # Muse Linux node protocol tests
./test_e2e.sh                                        # Qwen pipeline, downloads upstream
```

## Project map

- [**Compatibility & evidence**](docs/COMPATIBILITY.md) — per-app status, gaps and reproducible gates.
- [**Architecture**](docs/ARCHITECTURE.md) — what the transmutation pipeline actually does, and where the WINS/Wine boundary sits.
- [**Contributing a recipe**](docs/CONTRIBUTING.md) — add an app without weakening verification or user safety.
- [**Qwen reverse-engineering report**](docs/REVERSE_ENGINEERING.md) — the experiment that started the corpus.
- [**DeepSeek Harness run log**](apps/deepseek/docs/RUN.md) — a full worked example: payload map, patches, traps, first live turn.

## Adding an app

1. `apps/<app>/transmute.sh` — first comment line `# Summary: ...` (shown by `./transmute.sh list`); accept `--dest`, `--bin-dir`, `--uninstall`, `-h`.
2. `apps/<app>/pins.env` — every upstream input as URL + `*_SHA256`, with the date. If the vendor's bytes are not stable, pin the *payload* you execute and say so.
3. Use `lib/common.sh` (`verify_sha256`, `fetch_pinned`, `write_launcher`, `write_desktop_entry`), `lib/msix.py` for MSIX bundles, `lib/asar.py` to read files out of an `app.asar`.
4. Audit the platform-native packages; a missing Linux sibling usually only fails at first use, not at boot (`apps/deepseek/audit-natives.py` is the pattern).
5. Stage the build next to the destination and swap it in at the end; restore the previous install on failure.
6. Add an offline test under `tests/` (fail-closed input, uninstall keeps the profile, desktop entry bound to the real window class).

## ⚖️ Legal disclaimer & notice of non-affiliation

1. **Non-affiliation:** an independent interoperability project by **ISyCo Labs**, not affiliated with, endorsed by or sponsored by any vendor whose application it supports (Meta / Muse, Alibaba Group / Qwen, Manus AI, ByteDance / Dola and Doubao, Google / Gemini, Moonshot AI / Kimi, Hangzhou DeepSeek Artificial Intelligence).
2. **Trademarks:** all product names, marks and images belong to their respective owners.
3. **Zero redistribution:** the repository holds only original automation scripts, text patches and checksums. Vendor files are obtained by you from the vendor's official channels and transformed locally.
4. **Your compliance:** review and comply with each vendor's Terms of Service and license before downloading and running its client.

Licensed under the [MIT License](LICENSE).
