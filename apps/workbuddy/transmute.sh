#!/usr/bin/env bash
# ==============================================================================
# Summary: WorkBuddy AI (Tencent, official Windows build) -> Linux port
#          (lAInux corpus recipe).
#
# Input : WorkBuddy-win32-x64-user-<version>-<build>.exe (NSIS 3.11) supplied
#         by the user. Nothing upstream is tracked in git.
# Output: a runnable Electron staging tree, plus the `buddy` shims the desktop
#         app looks for when it decides whether the agent CLI is installed.
#
# Status: VERIFIED (2026-11-30). The shell boots, the window renders, sign-in
#         works and a real turn completes. The blocker was the at-rest
#         credential backend: `electron.workbuddyStorage` is a custom V8 API
#         inside Tencent's patched Windows Electron. `keys` extracts the build
#         material from the pinned installer at install time (a disposable
#         patched exe + a mini asar under Wine, two integrity layers
#         neutralised) and `main-shim.js` exposes loggerGet() on the Linux
#         runtime. The app then creates its own keyblob in the vendor's exact
#         format. See README.md § The credential backend, solved.
# ==============================================================================
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORPUS_ROOT="$(cd "$APP_DIR/../.." && pwd)"
# shellcheck source=../../lib/common.sh
source "$CORPUS_ROOT/lib/common.sh"
# shellcheck source=pins.env
source "$APP_DIR/pins.env"

ASAR="$CORPUS_ROOT/lib/asar.py"
APP_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/lainux/workbuddy"
DL="$APP_CACHE/downloads"
STAGE="${WB_STAGE:-$APP_CACHE/staging}"
BIN_DIR="${XDG_BIN_HOME:-$HOME/.local/bin}"
DESKTOP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICON_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
ICON_SIZES=(16 24 32 48 64 128 256 512 1024)
DUMP_TOOL="$APP_DIR/tools/at_rest_dump.py"
DUMP_JS="$APP_DIR/tools/keydump.js"
KEYS="$STAGE/resources/at-rest-keys.json"

usage() {
    cat <<EOF
WorkBuddy AI (Linux port) — verified 2026-11-30

  transmute.sh workbuddy verify  [installer.exe]   hash / size provenance
  transmute.sh workbuddy inspect [installer.exe]   verify + extract + payload map
  transmute.sh workbuddy stage   [installer.exe]   assemble a runnable staging tree
  transmute.sh workbuddy keys    [installer.exe]   extract the at-rest material (Wine)
  transmute.sh workbuddy shims                     write the \`buddy\`/\`buddycn\` shims
  transmute.sh workbuddy test                      offline tests (no Wine, no network)
  transmute.sh workbuddy install [installer.exe]   one command: stage + keys + shims
                                                   + launcher + desktop entry + icons
  transmute.sh workbuddy help

  Installer: <arg> > \$WB_EXE > ~/Descargas/\$WB_EXE_NAME > ~/Downloads/\$WB_EXE_NAME
  Cache: $APP_CACHE   Staging: $STAGE
  Notes: \`keys\` runs the vendor's own exe (a disposable patched copy) under
  Wine to read electron.workbuddyStorage.loggerGet(); the material stays in
  the cache (0600) and is gated by WB_AT_REST_LOGGER_SHA256 and
  WB_PROTECTOR_KEY_ID. No vendor bytes are tracked in git and ~/.workbuddy-ai
  is never touched. No installer is fetched automatically: the download page
  hands out the artifact from a JS-driven route with no stable public URL.
EOF
}

find_exe() {
    local p
    for p in "${1:-}" "${WB_EXE:-}" \
             "$HOME/Descargas/$WB_EXE_NAME" "$HOME/Downloads/$WB_EXE_NAME"; do
        [[ -n "$p" && -f "$p" ]] && { printf '%s' "$p"; return 0; }
    done
    return 1
}

cmd_verify() {
    local exe
    exe="$(find_exe "${1:-}")" || { log_err "installer not found ($WB_EXE_NAME)"; return 1; }
    log_info "installer : $exe"
    log_info "size      : $(stat -c%s "$exe") bytes (pinned $WB_EXE_SIZE)"
    log_info "sha256    : $(sha256sum "$exe" | awk '{print $1}')"
    if verify_sha256 "$exe" "$WB_EXE_SHA256" >/dev/null 2>&1; then
        log_ok "pinned installer for WorkBuddy $WB_VERSION"
    else
        log_err "installer does not match the pinned hash — a different build?"
        log_err "  expected $WB_EXE_SHA256"
        return 1
    fi
}

extract_payload() { # extract_payload <exe> -> prints payload dir
    local exe="$1" work="$2"
    if [[ -n "${WB_PAYLOAD_DIR:-}" && -f "${WB_PAYLOAD_DIR:-}/resources/app.asar" ]]; then
        log_info "reusing payload from $WB_PAYLOAD_DIR" >&2
        printf '%s\n' "$WB_PAYLOAD_DIR"; return 0
    fi
    require_cmds wine >&2 || return 1
    log_info "extracting NSIS payload with wine (a few minutes)…" >&2
    WINEPREFIX="$work/wineprefix" WINEDEBUG=-all WINEDLLOVERRIDES="mscoree,mshtml=" \
        wine "$exe" /S /D='C:\wb_tmp' >/dev/null 2>&1 || true
    local p="$work/wineprefix/drive_c/wb_tmp"
    [[ -f "$p/resources/app.asar" ]] || { log_err "extraction failed" >&2; return 1; }
    printf '%s\n' "$p"
}

cmd_inspect() {
    local exe payload work
    exe="$(find_exe "${1:-}")" || { log_err "installer not found"; return 1; }
    cmd_verify "$exe" || return 1
    work="$APP_CACHE/inspect-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$work"
    payload="$(extract_payload "$exe" "$work")" || return 1
    echo
    printf '  appVersion : %s\n' "$(python3 -c "import json;print(json.load(open('$payload/resources/install-manifest.json'))['appVersion'])" 2>/dev/null || echo '?')"
    printf '  electron   : %s (from resources/version)\n' "$(cat "$payload/version" 2>/dev/null)"
    printf '  app.asar   : %s bytes  sha256 %s\n' \
        "$(stat -c%s "$payload/resources/app.asar")" "$(sha256sum "$payload/resources/app.asar" | awk '{print $1}')"
    printf '  vendor     : %s\n' "$(ls "$payload/resources/vendor" 2>/dev/null | tr '\n' ' ')"
    printf '  win natives: %s\n' "$(python3 - "$payload/resources/install-manifest.json" <<'PY'
import json, sys
files = json.load(open(sys.argv[1]))["files"]
win = [f for f in files if any(t in f for t in ("win32", "x64-win32", "win-x64")) or f.endswith((".exe", ".dll"))]
print(len(win), "file(s), e.g.", ", ".join(f.split("/")[-1] for f in win[:4]))
PY
)"
    echo
    log_ok "payload map: $payload"
    log_info "next: ./transmute.sh workbuddy stage"
}

cmd_stage() {
    local exe payload stage ezip="${DL}/${WB_ELECTRON_ZIP_NAME}" ntxz="${DL}/${WB_NODE_TARBALL}"
    exe="$(find_exe "${1:-}")" || { log_err "installer not found"; return 1; }
    cmd_verify "$exe" || return 1
    require_cmds curl unzip tar python3 || return 1

    mkdir -p "$DL"
    [[ -f "$ezip" ]] || curl -fL --retry 3 -o "$ezip" \
        "https://github.com/electron/electron/releases/download/v$WB_ELECTRON_VERSION/$WB_ELECTRON_ZIP_NAME"
    verify_sha256 "$ezip" "$WB_ELECTRON_SHA256"
    [[ -f "$ntxz" ]] || curl -fL --retry 3 -o "$ntxz" \
        "https://nodejs.org/dist/v$WB_NODE_VERSION/$WB_NODE_TARBALL"
    verify_sha256 "$ntxz" "$WB_NODE_SHA256"

    local work="$APP_CACHE/.stage-$(date +%Y%m%d-%H%M%S)"; rm -rf "$work"; mkdir -p "$work"
    trap 'rm -rf "$work"' EXIT
    payload="$(extract_payload "$exe" "$work")" || return 1

    local got; got="$(sha256sum "$payload/resources/app.asar" | awk '{print $1}')"
    if [[ "$got" != "$WB_ASAR_SHA256" ]]; then
        log_err "payload drift: app.asar sha256 is $got (expected $WB_ASAR_SHA256)"; return 1
    fi
    log_ok "payload verified"

    local s="$work/stage"; mkdir -p "$s"
    unzip -q "$ezip" -d "$s"
    cp -a "$payload/resources/." "$s/resources/"
    rm -f "$s/resources/default_app.asar"
    chmod +x "$s/electron" 2>/dev/null || true
    cp -f "$s/electron" "$s/workbuddy"

    if command -v bunx >/dev/null 2>&1; then
        bunx --bun @electron/asar extract "$s/resources/app.asar" "$s/resources/app" >/dev/null
    else
        log_err "need bunx to unpack app.asar"; return 1
    fi
    ( cd "$s/resources/app.asar.unpacked" && tar cf - . ) 2>/dev/null | ( cd "$s/resources/app" && tar xf - --no-same-owner ) || true
    mv -f "$s/resources/app.asar" "$s/resources/app.asar.upstream"
    [[ -f "$s/resources/app/package.json" ]] || { log_err "asar unpack produced no package.json"; return 1; }

    # Linux node next to the CLI; the app skips its Windows vendor assets on Linux.
    tar -xJf "$ntxz" -C "$work" "node-v$WB_NODE_VERSION-linux-x64/bin/node"
    mkdir -p "$s/resources/runtime-linux"
    cp -f "$work/node-v$WB_NODE_VERSION-linux-x64/bin/node" "$s/resources/runtime-linux/node"
    chmod +x "$s/resources/runtime-linux/node"

    rm -rf "$STAGE"; mkdir -p "$(dirname "$STAGE")"; mv "$s" "$STAGE"
    trap - EXIT; rm -rf "$work"
    log_ok "staging ready: $STAGE ($(du -sh "$STAGE" | cut -f1))"
    log_warn "still Windows-only inside the payload: vendor/{node.zip,PortableGit,python},"
    log_warn "cli/bin/native/win32-*, cli/vendor/{ripgrep/x64-win32,genie-trash,sandbox}"
    log_info "next: ./transmute.sh workbuddy shims   then launch $STAGE/workbuddy --no-sandbox"
}

cmd_shims() {
    local stage="${1:-$STAGE}" node="$STAGE/resources/runtime-linux/node"
    [[ -x "$node" ]] || { log_err "no linux node at $node (run stage first)"; return 1; }
    local cli="$stage/resources/app/cli/bin/codebuddy"
    [[ -f "$cli" ]] || { log_err "no CLI at $cli"; return 1; }
    mkdir -p "$BIN_DIR"
    # The desktop app decides whether the agent CLI is installed with `which buddy`
    # (international) / `which buddycn` (cn variant).
    local name
    for name in buddy buddycn; do
        printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$node" "$cli" > "$BIN_DIR/$name"
        chmod +x "$BIN_DIR/$name"
        log_ok "shim: $BIN_DIR/$name"
    done
    PATH="$BIN_DIR:$PATH" "$BIN_DIR/buddy" --version | sed 's/^/  CLI version: /'
}

cmd_keys() {
    local exe payload work real_asar mini_hash real_hash dump
    exe="$(find_exe "${1:-}")" || { log_err "installer not found ($WB_EXE_NAME)"; return 1; }
    cmd_verify "$exe" || return 1
    require_cmds wine python3 || return 1
    [[ -x "$STAGE/workbuddy" && -f "$STAGE/resources/app/package.json" ]] || {
        log_err "no staging tree at $STAGE (run: ./transmute.sh workbuddy stage)"; return 1; }

    work="$APP_CACHE/keys-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$work"
    payload="$(extract_payload "$exe" "$work")" || return 1
    real_asar="$payload/resources/app.asar"
    verify_sha256 "$real_asar" "$WB_ASAR_SHA256" || return 1

    log_info "building the disposable key-dump archive…"
    python3 "$DUMP_TOOL" build-mini \
        "$real_asar" "$STAGE/resources/app/package.json" "$DUMP_JS" "$work/mini.asar" \
        > "$work/hashes" || return 1
    real_hash="$(sed -n 's/^REAL_HASH=//p' "$work/hashes")"
    mini_hash="$(sed -n 's/^MINI_HASH=//p' "$work/hashes")"
    if [[ ! "$real_hash" =~ ^[0-9a-f]{64}$ || ! "$mini_hash" =~ ^[0-9a-f]{64}$ ]]; then
        log_err "build-mini produced no hashes"; return 1
    fi
    log_ok "mini asar header hash: $mini_hash"

    python3 "$DUMP_TOOL" patch-exe \
        "$payload/WorkBuddyAI.exe" "$payload/WorkBuddyAI.dump.exe" \
        "$real_hash" "$mini_hash" || return 1

    # Guarded swap: the disposable patched exe runs the mini archive; the real
    # asar comes back and is re-verified before anything else touches it.
    mv "$real_asar" "$real_asar.orig"
    cp -f "$work/mini.asar" "$real_asar"
    dump="$work/wineprefix/drive_c/wb_keydump.json"; rm -f "$dump"
    log_info "extracting the at-rest material under Wine (up to 90 s)…"
    ( cd "$payload" && WINEPREFIX="$work/wineprefix" WINEDEBUG=-all \
        WINEDLLOVERRIDES="mscoree,mshtml=" \
        timeout 90 wine "$payload/WorkBuddyAI.dump.exe" --no-sandbox --disable-gpu \
        >"$work/wine.log" 2>&1 ) || true
    WINEPREFIX="$work/wineprefix" wineserver -k 2>/dev/null || true
    mv -f "$real_asar.orig" "$real_asar"
    verify_sha256 "$real_asar" "$WB_ASAR_SHA256" || {
        log_err "app.asar restore failed — do not run the app from this payload"; return 1; }

    if [[ ! -f "$dump" ]]; then
        log_err "no key dump produced (wine log: $work/wine.log)"
        tail -n 20 "$work/wine.log" >&2 || true
        return 1
    fi
    python3 "$DUMP_TOOL" emit "$dump" "$WB_AT_REST_LOGGER_SHA256" \
        "$WB_PROTECTOR_KEY_ID" "$KEYS" || return 1
    chmod 600 "$KEYS"
    rm -f "$dump"

    # main-shim.js: the stock Linux Electron lacks the custom API, so the shim
    # injects it before the real entry point runs. Generated here, never in git.
    cat > "$STAGE/resources/app/main-shim.js" <<'SHIM'
// main-shim.js — lAInux: Linux reimplementation of WorkBuddy's Windows at-rest
// credential backend. Stock Linux Electron has no electron.workbuddyStorage
// (a custom V8 API compiled into Tencent's patched Windows Electron), so this
// shim exposes loggerGet() with the build material the recipe extracted from
// the pinned installer (resources/at-rest-keys.json, cache only, mode 0600).
const fs = require('fs');
const path = require('path');
const electron = require('electron');
const KEYS_PATH = path.join(__dirname, '..', 'at-rest-keys.json');
const raw = fs.readFileSync(KEYS_PATH, 'utf8').trim();
if (electron && !electron.workbuddyStorage) {
  try {
    Object.defineProperty(electron, 'workbuddyStorage', {
      value: { loggerGet: () => raw },
      writable: true, enumerable: true, configurable: true
    });
    console.log('[at-rest-shim] electron.workbuddyStorage.loggerGet installed (linux shim)');
  } catch (e) {
    console.error('[at-rest-shim] could not attach workbuddyStorage:', e && e.message);
  }
}
module.exports = require('./main/index.js');
SHIM
    python3 - "$STAGE/resources/app/package.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path) as f:
    pkg = json.load(f)
pkg["main"] = "main-shim.js"
with open(path, "w") as f:
    json.dump(pkg, f, indent=2)
    f.write("\n")
print("  package.json main -> main-shim.js")
PY
    rm -f "$payload/WorkBuddyAI.dump.exe"
    log_ok "at-rest material: $KEYS (0600, cache only)"
    log_info "wine prefix kept for inspection: $work/wineprefix"
}

install_icons() { # install_icons <source.png>
    local src="$1" size dir out=0
    [[ -f "$src" ]] || { log_warn "no icon in the payload ($src)"; return 1; }
    for size in "${ICON_SIZES[@]}"; do
        dir="$ICON_ROOT/${size}x${size}/apps"
        mkdir -p "$dir"
        if command -v convert >/dev/null 2>&1; then
            convert "$src" -resize "${size}x${size}" "$dir/workbuddy-ai.png" 2>/dev/null || continue
        elif [[ "$size" == 1024 ]]; then
            cp -f "$src" "$dir/workbuddy-ai.png"
        else
            continue
        fi
        out=$((out + 1))
    done
    mkdir -p "$ICON_ROOT/1024x1024/apps"
    cp -f "$src" "$ICON_ROOT/1024x1024/apps/workbuddy-ai.png"
    command -v gtk-update-icon-cache >/dev/null 2>&1 && \
        gtk-update-icon-cache -f -t "$ICON_ROOT" >/dev/null 2>&1 || true
    log_ok "icons: $out sizes at $ICON_ROOT"
}

cmd_install() {
    local exe
    exe="$(find_exe "${1:-}")" || { log_err "installer not found ($WB_EXE_NAME)"; return 1; }
    cmd_verify "$exe" || return 1
    if [[ ! -x "$STAGE/workbuddy" || ! -f "$STAGE/resources/app/package.json" ]]; then
        log_info "no staging tree — building one"
        cmd_stage "$exe" || return 1
    else
        log_info "staging tree      : $STAGE (reused)"
    fi
    cmd_keys "$exe" || return 1
    cmd_shims || return 1

    mkdir -p "$BIN_DIR"
    cat > "$BIN_DIR/workbuddy-ai" <<EOF
#!/usr/bin/env bash
# WorkBuddy AI (Linux port) — generated by lainux
# --no-sandbox: Ubuntu 24.04+ restricts unprivileged user namespaces.
cd "$STAGE" || exit 1
exec ./workbuddy --no-sandbox --password-store=basic "\$@"
EOF
    chmod +x "$BIN_DIR/workbuddy-ai"
    log_ok "launcher: $BIN_DIR/workbuddy-ai"

    install_icons "$STAGE/resources/app/resources/icon.png" || true
    write_desktop_entry "$DESKTOP_DIR/workbuddy-ai.desktop" \
        "WorkBuddy AI" \
        "WorkBuddy AI desktop client (Linux port)" \
        "$BIN_DIR/workbuddy-ai" \
        "workbuddy-ai" \
        "$WB_WMCLASS" \
        "" \
        "Development;Utility;"

    log_ok "done — launch with: workbuddy-ai"
    log_info "user data lives in ~/.workbuddy-ai (never touched by this recipe)"
    log_warn "known gaps: slidep has no linux-x64 entry; CLI natives (node-pty,"
    log_warn "job-object, koffi, ripgrep, genie-trash) are Windows builds; the TSBX"
    log_warn "sandbox is Windows-only; the Turing SDK device-token refresh is"
    log_warn "skipped on Linux (cosmetic warn)."
}

cmd_test() {
    require_cmds python3 || return 1
    python3 -m unittest discover -s "$CORPUS_ROOT/tests" -p 'test_workbuddy_at_rest.py'
    bash "$CORPUS_ROOT/tests/test_workbuddy_recipe.sh"
}

case "${1:-}" in
    verify)  shift; cmd_verify  "${1:-}" ;;
    inspect) shift; cmd_inspect "${1:-}" ;;
    stage)   shift; cmd_stage   "${1:-}" ;;
    keys)    shift; cmd_keys    "${1:-}" ;;
    shims)   shift; cmd_shims   "${1:-}" ;;
    test)    shift; cmd_test ;;
    install) shift; cmd_install "${1:-}" ;;
    ""|-h|--help|help) usage ;;
    *) log_err "unknown command: $1"; usage; exit 1 ;;
esac
