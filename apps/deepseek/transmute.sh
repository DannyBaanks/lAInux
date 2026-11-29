#!/usr/bin/env bash
# ==============================================================================
# Summary: DeepSeek Harness Desktop (official Windows build) -> Linux port
#          investigation recipe (lAInux corpus).
#
# Input : the official NSIS installer the user downloaded from DeepSeek
#         (deepseek-harness-<version>-win-x64.exe). Never tracked in git.
# Output: a payload map in the cache: Electron version, app.asar hash, the
#         platform gates the shell enforces, and every native package that has
#         no Linux equivalent yet. `install` lands after the first live run.
#
# Status: inspect-only (2026-11-29). Upstream README: "Linux is not a
#         supported Desktop release target."  The shell is Electron 44.7.0 +
#         electron-builder with a bundled dsh runtime, so the payload is
#         portable JavaScript plus per-platform native modules.
# ==============================================================================
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORPUS_ROOT="$(cd "$APP_DIR/../.." && pwd)"
# shellcheck source=../../lib/common.sh
source "$CORPUS_ROOT/lib/common.sh"
# shellcheck source=pins.env
source "$APP_DIR/pins.env"

ASAR="$CORPUS_ROOT/lib/asar.py"
APP_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/lainux/deepseek"
DEST="${DSH_DEST:-${XDG_DATA_HOME:-$HOME/.local/share}/deepseek-harness}"

usage() {
    cat <<EOF
DeepSeek Harness (Linux port) — investigation recipe

  transmute.sh deepseek verify  [installer.exe]   hash / size provenance
  transmute.sh deepseek inspect [installer.exe]   verify + extract + payload map
  transmute.sh deepseek install [staging-dir]     deploy the Linux port + icon + launcher
  transmute.sh deepseek help

  Installer discovery: <arg> > \$DSH_EXE > ~/Descargas/$DSH_EXE_NAME > ~/Downloads/$DSH_EXE_NAME
  Artifacts: $APP_CACHE/<run>/
  Note: installer bytes are NOT stable upstream (two builds seen on 2026-11-29);
        verify records which known build you have and gates on the payload later.
EOF
}

find_exe() {
    local p
    for p in "${1:-}" "${DSH_EXE:-}" \
             "$HOME/Descargas/$DSH_EXE_NAME" "$HOME/Downloads/$DSH_EXE_NAME"; do
        [[ -n "$p" && -f "$p" ]] && { printf '%s' "$p"; return 0; }
    done
    return 1
}

classify() { # classify <sha256> <size> -> build label on stdout
    local sha="$1" size="$2"
    if [[ "$sha" == "$DSH_EXE_SHA256_A" && "$size" == "$DSH_EXE_SIZE_A" ]]; then echo "A"; return 0; fi
    if [[ "$sha" == "$DSH_EXE_SHA256_B" && "$size" == "$DSH_EXE_SIZE_B" ]]; then echo "B"; return 0; fi
    echo "unknown"
}

cmd_verify() {
    local exe sha size build
    exe="$(find_exe "${1:-}")" || { log_err "installer not found ($DSH_EXE_NAME)"; return 1; }
    sha="$(sha256sum "$exe" | awk '{print $1}')"
    size="$(stat -c%s "$exe")"
    build="$(classify "$sha" "$size")"
    log_info "installer : $exe"
    log_info "size      : $size bytes"
    log_info "sha256    : $sha"
    case "$build" in
        A|B) log_ok "known build $build of DeepSeek Harness $DSH_VERSION" ;;
        *)   log_warn "unrecognised build: upstream shipped different bytes than builds A/B"
             log_warn "  (recorded 2026-11-29; installer bytes are not stable, the payload gate is DSH_ASAR_SHA256)" ;;
    esac
}

cmd_inspect() {
    local exe work prefix root asar unpacked
    exe="$(find_exe "${1:-}")" || { log_err "installer not found ($DSH_EXE_NAME)"; return 1; }
    cmd_verify "$exe"

    require_cmds wine python3 sha256sum || return 1
    work="$APP_CACHE/$(date +%Y%m%d-%H%M%S)"
    prefix="$work/wineprefix"
    root="$prefix/drive_c/dsh_tmp"
    mkdir -p "$work"
    log_info "scratch   : $work"

    log_info "extracting NSIS payload with wine (isolated prefix, silent install)…"
    WINEPREFIX="$prefix" WINEDEBUG=-all WINEDLLOVERRIDES="mscoree,mshtml=" \
        wine "$exe" /S /D='C:\dsh_tmp' >/dev/null 2>&1 || true
    [[ -f "$root/resources/app.asar" ]] || { log_err "extraction failed: no resources/app.asar"; return 1; }
    log_ok "payload extracted ($(du -sh "$root" | cut -f1))"

    asar="$root/resources/app.asar"
    unpacked="$root/resources/app.asar.unpacked"

    echo
    log_info "— shell ————————————————————————————————————————————"
    printf '  electron   : %s\n' "$(cat "$root/version" 2>/dev/null || echo '?')"
    printf '  app.asar   : %s bytes\n' "$(stat -c%s "$asar")"
    printf '  asar sha256: %s\n' "$(sha256sum "$asar" | awk '{print $1}')"
    printf '  unpacked   : %s\n' "$(du -sh "$unpacked" 2>/dev/null | cut -f1)"
    printf '  runtime    : %s\n' "$(du -sh "$root/resources/runtime" 2>/dev/null | cut -f1)"
    printf '  versions   : %s\n' "$(tr -d '\n ' < "$root/resources/runtime/versions.json" 2>/dev/null)"

    mkdir -p "$work/app"
    python3 "$ASAR" --extract "$asar" package.json "$work/app/package.json" 2>/dev/null || true
    [[ -f "$work/app/package.json" ]] && python3 - "$work/app/package.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
print(f"  app        : {d.get('name')} {d.get('version')}  main={d.get('main')}")
print(f"  build      : {str(d.get('dshBuildCommit'))[:12]} dirty={d.get('dshBuildDirty')}")
pol=d.get('dshMandatoryUpdatePolicy') or {}
print(f"  policy     : origin={pol.get('origin')} auth={pol.get('authentication')}")
PY

    echo
    log_info "— platform gates (src/lib/main.js) ——————————————————"
    local main="$work/app/main.js"
    python3 "$ASAR" --extract "$asar" lib/main.js "$main" 2>/dev/null || true
    if [[ -f "$main" ]]; then
        grep -n -o 'if (!\["win32", "darwin"\].includes(process.platform)' "$main" | sed 's/^/  /' || true
        grep -n -o 'desktop policy: unsupported platform' "$main" | sed 's/^/  /' || true
        grep -c 'desktop policy: unsupported platform' "$main" | sed 's/^/  hits unsupported-platform: /'
    else
        log_warn "could not extract lib/main.js (asar layout changed?)"
    fi

    echo
    log_info "— native packages with no Linux build in the payload —"
    find "$unpacked" -maxdepth 3 -type d \( -name '*win32*' -o -name '*darwin*' -o -name '*-win-x64' \) \
        | sed "s|$unpacked/||" | sort | sed 's/^/  /'
    printf '  .node total : %s\n' "$(find "$unpacked" -name '*.node' | wc -l)"
    printf '  .node linux : %s\n' "$(find "$unpacked" -name '*.node' -path '*linux*' | wc -l)"

    echo
    log_ok "payload map: $work"
    log_info "next: patch lib/main.js platform allowlist, swap runtime binaries for Linux, then run."
}

# Sizes GNOME and friends ask for; the payload ships a single 1024x1024 PNG.
ICON_SIZES=(16 24 32 48 64 128 256 512 1024)

install_icons() { # install_icons <source.png>
    local src="$1" size dir out=0
    [[ -f "$src" ]] || { log_warn "no icon in the payload ($src)"; return 1; }
    for size in "${ICON_SIZES[@]}"; do
        dir="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/${size}x${size}/apps"
        mkdir -p "$dir"
        if command -v convert >/dev/null 2>&1; then
            convert "$src" -resize "${size}x${size}" "$dir/deepseek-harness.png" 2>/dev/null || continue
        elif [[ "$size" == 1024 ]]; then
            cp -f "$src" "$dir/deepseek-harness.png"
        else
            continue
        fi
        out=$((out + 1))
    done
    # GNOME also matches an icon file named after the window class.
    mkdir -p "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/1024x1024/apps"
    cp -f "$src" "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/1024x1024/apps/deepseek-ai-dsh-desktop.png"
    command -v gtk-update-icon-cache >/dev/null 2>&1 &&         gtk-update-icon-cache -f -t "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor" >/dev/null 2>&1 || true
    log_ok "Icons: $out sizes + wmclass copy"
}

cmd_install() {
    local src="${1:-$APP_CACHE/staging}"
    [[ -d "$src" ]] || { log_err "staging not found: $src (build it first, see docs/RUN.md)"; return 1; }
    [[ -x "$src/deepseek-harness" ]] || { log_err "no runnable deepseek-harness in $src"; return 1; }
    [[ -f "$src/resources/app/package.json" ]] || { log_err "app dir missing (asar not unpacked?)"; return 1; }

    log_info "staging : $src"
    log_info "dest    : $DEST"
    mkdir -p "$DEST"
    if command -v rsync >/dev/null 2>&1; then
        rsync -a --delete "$src/" "$DEST/"
    else
        cp -a "$src/." "$DEST/"
    fi
    log_ok "payload installed ($(du -sh "$DEST" | cut -f1))"

    install_icons "$DEST/resources/icon.png"

    write_launcher "${XDG_BIN_HOME:-$HOME/.local/bin}/deepseek-harness" "$DEST" "deepseek-harness" "DeepSeek Harness"
    # WM_CLASS of the packaged window is deepseek-ai-dsh-desktop; StartupWMClass
    # is what makes GNOME bind the running window to this entry (and its icon).
    write_desktop_entry \
        "${XDG_DATA_HOME:-$HOME/.local/share}/applications/deepseek-harness.desktop" \
        "DeepSeek Harness" \
        "DeepSeek Harness desktop client (Linux port)" \
        "${XDG_BIN_HOME:-$HOME/.local/bin}/deepseek-harness" \
        "deepseek-harness" \
        "deepseek-ai-dsh-desktop" \
        "" \
        "Development;Utility;"

    # The generic electron-updater feed is win-x64; on Linux it bails with
    # "APPIMAGE env is not defined" and never downloads. Left in place on
    # purpose: deleting it turns that harmless message into a config error.
    if [[ -f "$DEST/resources/app-update.yml" ]]; then
        log_info "updater : win-x64 feed left inert (not an AppImage)"
    fi

    log_ok "done — launch with: deepseek-harness"
    log_info "user data lives in ~/.dsh (never removed by this recipe)"
}

case "${1:-}" in
    verify)  shift; cmd_verify  "${1:-}" ;;
    install) shift; cmd_install "${1:-}" ;;
    inspect) shift; cmd_inspect "${1:-}" ;;
    ""|-h|--help|help) usage ;;
    *) log_err "unknown command: $1"; usage; exit 1 ;;
esac
