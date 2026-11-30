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
# Status: PARTIAL (2026-11-29). The shell boots on Linux, the main window
#         renders and the bundled agent CLI runs under Linux node — but the app
#         still shows "failed to load a critical component" because its
#         credential bootstrap reports symmetricAvailable=false /
#         asymmetricMaterialAvailable=false ("invalid-key") while the user is
#         not signed in. See README.md for the map and the open questions.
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

usage() {
    cat <<EOF
WorkBuddy AI (Linux port) — partial

  transmute.sh workbuddy verify [installer.exe]   hash / size provenance
  transmute.sh workbuddy inspect [installer.exe]  verify + extract + payload map
  transmute.sh workbuddy stage  [installer.exe]   assemble a runnable staging tree
  transmute.sh workbuddy shims  [staging]         write the \`buddy\`/\`buddycn\` shims
  transmute.sh workbuddy help

  Installer: <arg> > \$WB_EXE > ~/Descargas/\$WB_EXE_NAME > ~/Downloads/\$WB_EXE_NAME
  Cache: $APP_CACHE   Staging: $STAGE
  Known blocker: credential bootstrap (see README.md § Open). No installer for
  this app is fetched automatically: the download page hands out the artifact
  from a JS-driven route with no stable public URL.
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

case "${1:-}" in
    verify)  shift; cmd_verify  "${1:-}" ;;
    inspect) shift; cmd_inspect "${1:-}" ;;
    stage)   shift; cmd_stage   "${1:-}" ;;
    shims)   shift; cmd_shims   "${1:-}" ;;
    ""|-h|--help|help) usage ;;
    *) log_err "unknown command: $1"; usage; exit 1 ;;
esac
